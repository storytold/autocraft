// A claim repeated with the same id (its reply was lost) gets the reply the server first gave: the same lease, with the pins that
// lease was leased with, whatever models the repeat sent. Also: a give-back for a moved tier skips nobody, the status reply carries
// the owner's tiers, and a revoked runner gets no reply. Server side (claimCall, releaseCall) and over HTTP. Each test has its own
// database, so the calls one test queues are not taken by another.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { addLogin } from "../src/access.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import { createToken, revokeToken } from "../src/dash/mcp/tokens.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { claimCall, enqueueCall, releaseCall, type Caller } from "../src/remote/calls.ts";
import { listHelpers, parseStatus, storeStatus } from "../src/remote/helpers.ts";
import { CLAIM_ID_TTL_S, PROTOCOL_VERSION, ROUTES, type Claim } from "../src/remote/protocol.ts";
import { setRunnerTiers } from "../src/remote/tiers.ts";
import { reportingTaskRunner } from "./fake-runner.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { grantWrite } from "./helpers/writers.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "runner-replay-"));
const TIERS = { top: "opus", mid: "sonnet", small: "haiku" } as const;
const canWrite = async () => true;
let db: Awaited<ReturnType<typeof connectDb>>;
let file = "";
let n = 0;
const requestId = () => `replay-claim-${String(++n).padStart(6, "0")}`;
const claimOf = (id: string, tiers: Claim["tiers"]): Claim => ({ requestId: id, protocol: PROTOCOL_VERSION, helperVersion: "1.19.0", harness: "claude", harnessVersion: "2.1.323", tiers });

/** A database of its own, with the repo and the item the test's calls name. */
async function fresh(): Promise<void> {
  file = join(dir, `t-${++n}.db`);
  db = await connectDb(file);
  await putRepos(db, [{ name: "photocraft", visibility: "PUBLIC" }]);
  const T0 = new Date().toISOString();
  await db.run(db.k.insertInto("items").values({ repo: "photocraft", number: 7, kind: "pr", state: "OPEN", title: "t", author: "alice", created_at: T0, updated_at: T0 }));
}

/** Queues `count` top-tier calls. */
async function queue(count = 1): Promise<void> {
  for (let i = 0; i < count; i++) {
    await enqueueCall(db, {
      promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 7 }], level: 2, maxAttempts: 1,
      bundle: { stdin: "x", timeoutSeconds: 600, mcpServers: [], hints: {}, mounts: [], keepSession: false, system: null } as never,
    });
  }
}
const leasedCount = async () => (await db.all(db.k.selectFrom("remote_calls").select("id").where("state", "=", "leased"))).length;

/** A fresh operator Task Runner of its own login, ready and idle: it may take every call. */
async function runner(login = `rp${++n}`): Promise<Caller> {
  const id = await reportingTaskRunner(db, login, 4, "operator");
  return { tokenId: id, login, role: "operator" };
}

test("a lease carries the model it was leased with for its tier, and only that tier", async () => {
  await fresh();
  const caller = await runner();
  await queue(1);
  const r = await claimCall(db, caller, claimOf(requestId(), TIERS), canWrite);
  assert.ok(r.lease, "the runner takes the one call");
  assert.deepEqual(r.lease.pins, { top: "opus" });
});

test("a repeated claim gets the first reply: the same lease and pins, though the repeat names a model the owner now uses", async () => {
  await fresh();
  const caller = await runner();
  await queue(2);
  const id = requestId();
  const first = await claimCall(db, caller, claimOf(id, { top: "opus" }), canWrite);
  // The owner moved top to a full id of the same family, and the repeat sends it: the lease keeps the first claim's pin.
  const repeat = await claimCall(db, caller, claimOf(id, { top: "claude-opus-5-5" }), canWrite);
  assert.ok(first.lease && repeat.lease);
  assert.equal(repeat.lease.id, first.lease.id);
  assert.equal(repeat.lease.secret, first.lease.secret);
  assert.deepEqual(repeat.lease.pins, { top: "opus" });
  assert.equal(await leasedCount(), 1, "the repeat leased no second call");
});

test("concurrent repeats of one claim id share one reply: one call is leased", async () => {
  await fresh();
  const caller = await runner();
  await queue(2);
  const id = requestId();
  const [a, b] = await Promise.all([claimCall(db, caller, claimOf(id, TIERS), canWrite), claimCall(db, caller, claimOf(id, TIERS), canWrite)]);
  assert.ok(a.lease && b.lease);
  assert.equal(a.lease.id, b.lease.id);
  assert.equal(await leasedCount(), 1);
});

test("a claim id is the runner's: another runner repeating it gets no lease of the first one's", async () => {
  await fresh();
  const first = await runner();
  const other = await runner();
  await queue(1);
  const id = requestId();
  const got = await claimCall(db, first, claimOf(id, TIERS), canWrite);
  assert.ok(got.lease);
  const theirs = await claimCall(db, other, claimOf(id, TIERS), canWrite);
  assert.equal(theirs.lease, null, "the id repeats for the other runner, which finds no call of its own to take");
});

test("past the id's TTL the server forgets the reply: a repeat is answered afresh, with the pins of the tiers it names", async () => {
  await fresh();
  const caller = await runner();
  await queue(1);
  const id = requestId();
  const t0 = Date.now();
  const first = await claimCall(db, caller, claimOf(id, { top: "opus" }), canWrite, t0);
  const later = await claimCall(db, caller, claimOf(id, { top: "claude-opus-5-5" }), canWrite, t0 + 10 * CLAIM_ID_TTL_S * 1000);
  assert.ok(first.lease && later.lease);
  // The first try's lease went back unused (the repeat could not have it): the repeat's secret is the new one, its pins the new models.
  assert.notEqual(later.lease.secret, first.lease.secret);
  assert.deepEqual(later.lease.pins, { top: "claude-opus-5-5" });
});

test("a tier the owner advertises no longer is not leased, and a claim naming no usable model gets an empty reply that says why", async () => {
  await fresh();
  const caller = await runner();
  await setRunnerTiers(db, caller.login, caller.tokenId, { top: null });
  await queue(1);
  const none = await claimCall(db, caller, claimOf(requestId(), TIERS), canWrite);
  assert.equal(none.lease, null, "a top call is not leased to a runner that advertises no top tier");
  // No usable tier is an empty reply, not a refusal: it carries the owner's tiers, so the runner still learns them.
  const unusable = await claimCall(db, caller, claimOf(requestId(), { top: "x;rm" }), canWrite);
  assert.equal(unusable.lease, null);
  assert.match("reason" in unusable ? unusable.reason ?? "" : "", /accepted model|no tier/);
  assert.ok("tiers" in unusable && unusable.tiers, "the reply carries the owner's tiers");
});

test("a give-back for a moved tier is offered to the runner again at once; any other give-back is skipped", async () => {
  await fresh();
  const moved = await runner();
  await queue(1);
  const got = await claimCall(db, moved, claimOf(requestId(), TIERS), canWrite);
  assert.ok(got.lease);
  assert.equal(await releaseCall(db, got.lease.secret, { reason: "the owner's tiers moved", moved: true }), true);
  const again = await claimCall(db, moved, claimOf(requestId(), TIERS), canWrite);
  assert.equal(again.lease?.id, got.lease.id, "the same runner takes the call back straight away");

  // Control: the same give-back without the moved flag keeps the runner off the call for the release wait.
  await fresh();
  const skipped = await runner();
  await queue(1);
  const other = await claimCall(db, skipped, claimOf(requestId(), TIERS), canWrite);
  assert.ok(other.lease);
  assert.equal(await releaseCall(db, other.lease.secret, { reason: "could not start" }), true);
  const blocked = await claimCall(db, skipped, claimOf(requestId(), TIERS), canWrite);
  assert.equal(blocked.lease, null, "an ordinary give-back keeps this runner off the call");
});

test("over HTTP: the status reply carries the owner's tiers, {} while none is set", async () => {
  await fresh();
  const login = "rs1";
  await addLogin(db, "cli", login, "operator", null);
  await grantWrite(db, login, ["photocraft"]);
  const { token, row } = await createToken(db, login, "status helper", { kind: "runner" });
  const s = await serve();
  try {
    const status = () => postJson(s.url, ROUTES.status, token, { readiness: "ready", harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 20, weekly: 20 }, slots: 1, busy: 0 });
    const before = await status();
    assert.equal(before.status, 200);
    assert.deepEqual(before.json.tiers, {});
    await setRunnerTiers(db, login, row.id, { small: null, mid: "sonnet" });
    // A runner that takes no calls reports again and reads the change here, with no claim of its own.
    const after = await status();
    assert.deepEqual(after.json.tiers, { small: null, mid: "sonnet" });
  } finally {
    await s.close();
  }
});

test("over HTTP: a status reply carries the tiers of its own credential only, not another runner's of the same login", async () => {
  await fresh();
  const login = "ra1";
  await addLogin(db, "cli", login, "operator", null);
  const a = await createToken(db, login, "first helper", { kind: "runner" });
  const b = await createToken(db, login, "second helper", { kind: "runner" });
  for (const h of [a, b]) await storeStatus(db, h.row.id, login, parseStatus({ slots: 1, busy: 0, readiness: "ready", harness: "claude", models: TIERS, reserve: { fiveHour: 20, weekly: 20 } }));
  await setRunnerTiers(db, login, b.row.id, { small: null, mid: "sonnet" });
  const s = await serve();
  try {
    const body = { readiness: "ready", harness: "claude", models: TIERS, reserve: { fiveHour: 20, weekly: 20 }, slots: 1, busy: 0 };
    const seenByA = await postJson(s.url, ROUTES.status, a.token, body);
    assert.equal(seenByA.status, 200);
    assert.deepEqual(seenByA.json.tiers, {}, "the first helper's reply shows no tiers of the second's");
    const seenByB = await postJson(s.url, ROUTES.status, b.token, body);
    assert.deepEqual(seenByB.json.tiers, { small: null, mid: "sonnet" });
  } finally {
    await s.close();
  }
});

test("over HTTP: a runner with no tier to take calls reports unavailable with its reason, and the runner list shows it", async () => {
  await fresh();
  const login = "ru1";
  await addLogin(db, "cli", login, "operator", null);
  const { token, row } = await createToken(db, login, "unavailable helper", { kind: "runner" });
  const s = await serve();
  try {
    const reason = "no tier can take calls: top: its owner advertises no top tier (set_runner_tiers)";
    const sent = await postJson(s.url, ROUTES.status, token, { readiness: "unavailable", reason, harness: "claude", models: {}, reserve: { fiveHour: 20, weekly: 20 }, slots: 1, busy: 0 });
    assert.equal(sent.status, 200, "a server that knows the readiness takes it");
    const [listed] = await listHelpers(db, login, Date.now());
    assert.equal(listed?.tokenId, row.id);
    assert.equal(listed?.readiness, "unavailable");
    assert.equal(listed?.reason, reason);
    assert.deepEqual(listed?.models, {}, "no model is shown for a runner that runs none");
  } finally {
    await s.close();
  }
});

test("over HTTP: a repeated claim gets the same lease and pins; a revoked runner gets no reply, repeated or not", async () => {
  await fresh();
  const login = "rh1";
  await addLogin(db, "cli", login, "operator", null);
  await grantWrite(db, login, ["photocraft"]);
  const { token, row } = await createToken(db, login, "claim helper", { kind: "runner" });
  await storeStatus(db, row.id, login, parseStatus({ slots: 4, busy: 0, readiness: "ready", harness: "claude", models: TIERS, reserve: { fiveHour: 0, weekly: 0 } }));
  await queue(2);
  const s = await serve();
  try {
    const id = requestId();
    const first = await postJson(s.url, ROUTES.claim, token, claimOf(id, { top: "opus" }));
    assert.equal(first.status, 200);
    assert.ok(first.json.lease, "the HTTP claim leases a call");
    assert.deepEqual(first.json.lease.pins, { top: "opus" });
    const repeat = await postJson(s.url, ROUTES.claim, token, claimOf(id, { top: "claude-opus-5-5" }));
    assert.equal(repeat.json.lease.secret, first.json.lease.secret);
    assert.deepEqual(repeat.json.lease.pins, { top: "opus" });

    // Revoked: the same credential gets no reply, the repeated id included.
    assert.equal(await revokeToken(db, login, row.id, "runner"), true);
    const refused = await postJson(s.url, ROUTES.claim, token, claimOf(id, { top: "opus" }));
    assert.ok(refused.status >= 400 && refused.status < 500, `refused, got ${refused.status}`);
    assert.equal(refused.json.lease, undefined);
    const refusedStatus = await postJson(s.url, ROUTES.status, token, { readiness: "ready", harness: "claude", models: TIERS, reserve: { fiveHour: 0, weekly: 0 } });
    assert.ok(refusedStatus.status >= 400 && refusedStatus.status < 500);
  } finally {
    await s.close();
  }
});

test("over HTTP: a release for a moved tier goes back with no skip", async () => {
  await fresh();
  const login = "rr1";
  await addLogin(db, "cli", login, "operator", null);
  await grantWrite(db, login, ["photocraft"]);
  const { token, row } = await createToken(db, login, "release helper", { kind: "runner" });
  await storeStatus(db, row.id, login, parseStatus({ slots: 4, busy: 0, readiness: "ready", harness: "claude", models: TIERS, reserve: { fiveHour: 0, weekly: 0 } }));
  await queue(1);
  const s = await serve();
  try {
    const got = await postJson(s.url, ROUTES.claim, token, claimOf(requestId(), TIERS));
    assert.ok(got.json.lease);
    const released = await postJson(s.url, ROUTES.release, got.json.lease.secret, { reason: "the owner's tiers moved", moved: true });
    assert.equal(released.status, 200);
    const again = await postJson(s.url, ROUTES.claim, token, claimOf(requestId(), TIERS));
    assert.equal(again.json.lease?.id, got.json.lease.id, "the same runner takes the call back at once");
  } finally {
    await s.close();
  }
});

/** The dashboard server on the current test's database, with the routes the runner talks to. */
async function serve(): Promise<{ url: string; close(): Promise<void> }> {
  const perms = join(dir, `perms-${n}.json`);
  writeFileSync(perms, "{}");
  const config = loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: file, AUTOCRAFT_DEV_PERMS: perms });
  const s = await startServer({ config, db, provider: new FakeProvider(perms), routes: apiRoutes() });
  return { url: s.url, close: async () => { await s.close(); } };
}

/** A POST with a bearer credential; the JSON reply, whatever its status. */
async function postJson(base: string, route: string, bearer: string, body: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(`${base}${route}`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : {} };
}
