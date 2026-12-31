// set_runner_tiers: only a runner's own user sets its tiers; a change the owner may not make is refused with its reason and stores
// nothing; an accepted change reaches the runner on its next claim (ClaimReply.tiers), where the runner applies it over its own
// setting (worker modelsOf); and each change is audited, a change that changes nothing is not.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadRunnerSnapshot } from "../src/data/runners/runner-snapshot.ts";
import { acceptedModels } from "../src/remote/mode.ts";
import { tiersOf } from "../src/remote/view.ts";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import type { Role } from "../src/dash/types.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { claimCall, claimTiers, type Caller } from "../src/remote/calls.ts";
import * as runnersApi from "../src/dash/api/runners.ts";
import { HttpError } from "../src/dash/server/util.ts";
import { PROTOCOL_VERSION, type Claim, type ServedTiers } from "../src/remote/protocol.ts";
import { setRunnerTiers } from "../src/remote/tiers.ts";
import { reportingTaskRunner } from "./fake-runner.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";
import * as helper from "../worker/autocraft.mjs";

mkdirSync(SCRATCH, { recursive: true });
const db = await connectDb(join(mkdtempSync(join(SCRATCH, "runner-tiers-")), "t.db"));

const env = (login: string, role: Role): McpEnv => ({
  db, baseUrl: null, credential: "connector", canAnswer: true, expensive: () => 0, commandItems: () => 0,
  user: async () => ({ login, role, canWrite: async () => true, canRead: async () => true }) as never,
});
const call = (e: McpEnv, name: string, args: unknown) => handleMcp(e, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as Promise<{ result: { isError?: boolean; content: { text: string }[] } }>;
const storedTiers = async (id: number): Promise<ServedTiers | null> => {
  const row = await db.get(db.k.selectFrom("remote_helpers").select("tiers").where("token_id", "=", id));
  return row?.tiers ? (JSON.parse(row.tiers) as ServedTiers) : null;
};
const auditRows = () => db.all(db.k.selectFrom("audit").select(["login", "details"]).where("action", "=", "runner-tiers"));

/** A claim of the runner `caller` with nothing queued: the reply carries what the server sends the runner back. */
const claimOf = (caller: Caller) => {
  const claim: Claim = {
    requestId: `tiers-claim-${caller.tokenId}-${Math.random().toString(36).slice(2)}`, protocol: PROTOCOL_VERSION, helperVersion: "1.19.0", harness: "claude", harnessVersion: "2.1.323",
    tiers: { top: "opus", mid: "sonnet", small: "haiku" },
  };
  return claimCall(db, caller, claim, async () => true, Date.now());
};

test("only a runner's own user sets its tiers: another user, an operator included, finds no such runner", async () => {
  const id = await reportingTaskRunner(db, "alice", 4, "maintainer");
  const bob = await call(env("bob", "operator"), "set_runner_tiers", { runner: String(id), small: null });
  assert.equal(bob.result.isError, true);
  assert.match(bob.result.content[0]!.text, /no Task Runner with the id or name/);
  assert.equal(await storedTiers(id), null);

  const own = await call(env("alice", "maintainer"), "set_runner_tiers", { runner: String(id), small: null });
  assert.equal(own.result.isError, undefined);
  assert.deepEqual(await storedTiers(id), { small: null });
});

test("a change the owner may not make is refused with its reason and stores nothing", async () => {
  const id = await reportingTaskRunner(db, "dana", 4, "maintainer");
  const me = env("dana", "maintainer");
  const refused = async (args: Record<string, unknown>, why: RegExp) => {
    const r = await call(me, "set_runner_tiers", { runner: String(id), ...args });
    assert.equal(r.result.isError, true, JSON.stringify(args));
    assert.match(r.result.content[0]!.text, why);
  };
  // A family the tier does not accept (remote_models: top takes opus and astra): retiering top to sonnet is refused.
  await refused({ top: "sonnet" }, /the top tier accepts opus or astra/);
  // A model of another harness.
  await refused({ small: "gpt-6.3-astra" }, /is no claude model/);
  // Not a model name at all.
  await refused({ mid: "sonnet; rm -rf /" }, /is no claude model/);
  await refused({ mid: 7 }, /"mid" must be a string/);
  // A tier that is not one.
  await refused({ large: "opus" }, /unknown argument "large"/);
  // No tier to set.
  await refused({}, /missing|name at least one tier/);
  assert.equal(await storedTiers(id), null);

  // A runner that has never reported its harness cannot be set: its models are not known yet.
  await createToken(db, "erin", "not yet started", { kind: "runner" });
  const erin = await db.get(db.k.selectFrom("mcp_tokens").select("id").where("login", "=", "erin"));
  const early = await call(env("erin", "maintainer"), "set_runner_tiers", { runner: String(erin!.id), top: "opus" });
  assert.equal(early.result.isError, true);
  assert.match(early.result.content[0]!.text, /has not reported its harness yet/);
});

test("an accepted change reaches the runner on its next claim, and the runner applies it over its own setting", async () => {
  // An operator's runner: a claim holds its credential only for a role that may take calls (a maintainer needs write access).
  const id = await reportingTaskRunner(db, "frank", 4, "operator");
  const frank = env("frank", "operator");
  const caller: Caller = { tokenId: id, login: "frank", role: "operator" };

  // Before any change the reply carries no tiers of the owner's: the runner keeps its own.
  assert.deepEqual((await claimOf(caller)).tiers, {});

  // Capped: the runner advertises no small tier.
  assert.equal((await call(frank, "set_runner_tiers", { runner: String(id), small: null })).result.isError, undefined);
  const capped = await claimOf(caller);
  assert.deepEqual(capped.tiers, { small: null });
  // The runner's own config.json says mid is haiku; the owner's null for small takes the tier away and leaves the rest.
  assert.equal(helper.modelsOf(helper.claudeAdapter, { tiers: { mid: "haiku" } }, capped.tiers).small, undefined);
  assert.equal(helper.modelsOf(helper.claudeAdapter, { tiers: { mid: "haiku" } }, capped.tiers).mid, "haiku");

  // Its own setting again: "" removes the entry, and the runner's default for small returns.
  assert.equal((await call(frank, "set_runner_tiers", { runner: String(id), small: "" })).result.isError, undefined);
  const back = await claimOf(caller);
  assert.deepEqual(back.tiers, {});
  assert.equal(helper.modelsOf(helper.claudeAdapter, { tiers: {} }, back.tiers).small, "haiku");

  // A model the owner names replaces the runner's own, whatever its config says.
  assert.equal((await call(frank, "set_runner_tiers", { runner: String(id), top: "claude-opus-5-5" })).result.isError, undefined);
  const named = await claimOf(caller);
  assert.equal(helper.modelsOf(helper.claudeAdapter, { tiers: { top: "sonnet" } }, named.tiers).top, "claude-opus-5-5");
});

test("a call runs the model its claim named: a tier the owner moved since, of any family, goes back unused", () => {
  // The lease pins the models of its claim. Sonnet on an Opus call is a mismatch too, not only a different version of it.
  const pins = { top: "opus", mid: "sonnet" } as const;
  assert.equal(helper.pinMismatch(pins, "top", "opus"), null);
  assert.match(String(helper.pinMismatch(pins, "top", "sonnet")), /top tier runs sonnet now, not the opus/);
  assert.match(String(helper.pinMismatch(pins, "top", undefined)), /runs no model now/);
  // A lease claimed before pins were kept has nothing to check against.
  assert.equal(helper.pinMismatch(undefined, "top", "sonnet"), null);
});

test("the runner keeps its own setting for a model it cannot take as a name", () => {
  // A stored value that is no safe name is left out: the runner's own model stands.
  assert.equal(helper.modelsOf(helper.claudeAdapter, { tiers: { mid: "haiku" } }, { mid: "sonnet; rm" }).mid, "haiku");
});

test("each change is audited with its tiers, and a change that changes nothing is not", async () => {
  const id = await reportingTaskRunner(db, "gus", 4, "maintainer");
  const gus = env("gus", "maintainer");
  const before = (await auditRows()).length;
  assert.equal((await call(gus, "set_runner_tiers", { runner: String(id), mid: null })).result.isError, undefined);
  const after = await auditRows();
  assert.equal(after.length, before + 1);
  const row = after.at(-1)!;
  assert.equal(row.login, "gus");
  assert.match(String(row.details), /"mid":null/);
  // The same change again stores the same tiers, so nothing is audited.
  assert.equal((await call(gus, "set_runner_tiers", { runner: String(id), mid: null })).result.isError, undefined);
  assert.equal((await auditRows()).length, before + 1);
  // A refused change is not audited either.
  assert.equal((await call(gus, "set_runner_tiers", { runner: String(id), top: "sonnet" })).result.isError, true);
  assert.equal((await auditRows()).length, before + 1);
});

test("overlapping changes to one runner both stick: each reads the stored tiers the other one left", async () => {
  // Two setters in flight at once (two dashboard tabs, or an MCP call beside the Connect page): neither may save over the other.
  const id = await reportingTaskRunner(db, "hal", 4, "maintainer");
  const before = (await auditRows()).length;
  await Promise.all([
    setRunnerTiers(db, "hal", id, { small: null }),
    setRunnerTiers(db, "hal", id, { mid: null }),
  ]);
  assert.deepEqual(await storedTiers(id), { small: null, mid: null });
  // Each change is audited once, and the later one's audit shows the tiers the earlier one had stored.
  const rows = (await auditRows()).slice(before);
  assert.equal(rows.length, 2);
  assert.ok(rows.some((r) => /"was":\{"small":null\}/.test(String(r.details))));
});

test("the runner list shows the tiers the owner set, beside the models the runner runs", async () => {
  const id = await reportingTaskRunner(db, "hana", 4, "maintainer");
  await call(env("hana", "maintainer"), "set_runner_tiers", { runner: String(id), small: null });
  const list = await call(env("hana", "maintainer"), "list_runners", {});
  assert.match(list.result.content[0]!.text, /small[^\n]*not advertised|not advertised/);
});

test("a tier the owner took away is not eligible, even on a claim that still names its model", () => {
  const claim = { tiers: { top: "opus", mid: "sonnet", small: "haiku" }, harness: "claude" as const };
  const accepted = { top: ["opus"], mid: ["sonnet"], small: ["haiku"] };
  const offered = (stored: ServedTiers) => [...claimTiers(claim, accepted, {}, stored)].sort();
  assert.deepEqual(offered({ small: null }), ["mid", "top"]);
  assert.deepEqual(offered({}), ["mid", "small", "top"]);
  // A stored model is no reason to drop the tier: the claim's own model still serves it.
  assert.deepEqual(offered({ small: "haiku" }), ["mid", "small", "top"]);
});

test("the tiers endpoint refuses empty, null and invalid input with a 400 and stores nothing", async () => {
  const id = await reportingTaskRunner(db, "ivy", 4, "maintainer");
  const user = { login: "ivy", role: "maintainer", canWrite: async () => true, canRead: async () => true } as never;
  const post = (json: unknown) => runnersApi.tiers(db, { method: "POST", path: "/api/runners/tiers", params: {}, query: new URLSearchParams(), form: new URLSearchParams(), json, user, csrf: "", nonce: "" } as never);
  const refused = (json: unknown, why: RegExp) =>
    assert.rejects(post(json), (e: unknown) => e instanceof HttpError && e.status === 400 && why.test(e.message), JSON.stringify(json));
  await refused(undefined, /the body must be a JSON object/);
  await refused({ id, tiers: null }, /tiers must be an object/);
  await refused({ id, tiers: [] }, /tiers must be an object/);
  await refused({ id, tiers: {} }, /name at least one tier/);
  await refused({ id, tiers: { top: 7 } }, /top: a model name/);
  await refused({ id, tiers: { huge: "opus" } }, /unknown tier huge/);
  await refused({ id, tiers: { small: null }, extra: 1 }, /unknown setting extra/);
  await refused({ id: "ivy", tiers: { small: null } }, /id must be a Task Runner id/);
  await refused({ id, tiers: { top: "x".repeat(65) } }, /a model name of up to 64 characters/);
  assert.equal(await storedTiers(id), null);
  // The same endpoint takes a valid null, and the stored setting reads back as it was sent.
  await post({ id, tiers: { small: null } });
  assert.deepEqual(await storedTiers(id), { small: null });
});

test("a tier the owner set to null is not offered, though the runner still reports its model until its next status", async () => {
  // The runner reports top, mid and small; the owner takes small away. Routing reads the snapshot's models, so small must not be offered.
  const id = await reportingTaskRunner(db, "jo", 4, "maintainer");
  assert.equal((await call(env("jo", "maintainer"), "set_runner_tiers", { runner: String(id), small: null })).result.isError, undefined);
  const row = (await loadRunnerSnapshot(db, Date.now())).runners.find((r) => r.tokenId === id)!;
  const offered = tiersOf(row.models, await acceptedModels(db));
  assert.ok(offered.has("mid"), "a tier the owner left alone is still offered");
  assert.equal(offered.has("small"), false);
  assert.equal(row.models.small, undefined);
});

test("a change that would leave every tier not advertised is refused, alone or as the last of several", async () => {
  const id = await reportingTaskRunner(db, "kit", 4, "maintainer");
  const kit = env("kit", "maintainer");
  const refused = await call(kit, "set_runner_tiers", { runner: String(id), top: null, mid: null, small: null });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0]!.text, /every tier would be not advertised/);
  assert.equal(await storedTiers(id), null);

  assert.equal((await call(kit, "set_runner_tiers", { runner: String(id), small: null })).result.isError, undefined);
  const last = await call(kit, "set_runner_tiers", { runner: String(id), top: null, mid: null });
  assert.equal(last.result.isError, true);
  assert.deepEqual(await storedTiers(id), { small: null }, "the refused change stores nothing");
  // A tier given back to the runner's own setting is not a null, so the change is accepted.
  assert.equal((await call(kit, "set_runner_tiers", { runner: String(id), top: "" })).result.isError, undefined);
});

test("a repeated claim id sends its first try's models for as long as the server keeps its reply, and the current ones after", () => {
  const sent = new Map<string, { at: number; models: Partial<Record<"top" | "mid" | "small", string>> }>();
  assert.deepEqual(helper.claimModelsFor(sent, "r1", { small: "haiku" }, 0), { small: "haiku" });
  // Within the TTL the repeat sends the first try's models, though the owner has moved the tier since.
  assert.deepEqual(helper.claimModelsFor(sent, "r1", { small: "opus" }, helper.CLAIM_ID_TTL_MS - 1), { small: "haiku" });
  // The TTL runs from the first try, not from the repeat: past it the server has forgotten the id, so the repeat is a new claim.
  assert.deepEqual(helper.claimModelsFor(sent, "r1", { small: "opus" }, helper.CLAIM_ID_TTL_MS + 1), { small: "opus" });
  assert.equal(sent.has("r1"), true);
});

test("ids past their TTL leave the cache, so it does not grow with every claim", () => {
  const sent = new Map<string, { at: number; models: Partial<Record<"top" | "mid" | "small", string>> }>();
  helper.claimModelsFor(sent, "old", { small: "haiku" }, 0);
  helper.claimModelsFor(sent, "new", { small: "haiku" }, helper.CLAIM_ID_TTL_MS);
  assert.equal(sent.has("old"), false);
  assert.equal(sent.has("new"), true);
});

test("the owner's tiers overlay a copy: the adapter's own models and the config are not changed by it", () => {
  const shared: Partial<Record<"top" | "mid" | "small", string>> = { top: "opus", mid: "sonnet", small: "haiku" };
  const adapter = { ...helper.claudeAdapter, models: () => shared };
  const cfg = { tiers: { mid: "haiku" } };
  const served = { small: null, top: "sonnet" } as const;
  assert.equal(helper.modelsOf(adapter as never, cfg as never, served).small, undefined);
  assert.equal(helper.modelsOf(adapter as never, cfg as never, served).small, undefined, "the same again");
  assert.equal(shared.small, "haiku", "the adapter's object is not changed");
  assert.deepEqual(cfg, { tiers: { mid: "haiku" } }, "the config is not changed");
  assert.deepEqual(served, { small: null, top: "sonnet" });
});

test("a lease whose tier the owner moved since its claim is released by the runner, with the pinned model's reason", async () => {
  // Stub server: the call's bundle, and the release the runner sends. The harness is a stub binary; the pin check stops the run before it.
  const dir = mkdtempSync(join(SCRATCH, "release-"));
  const releases: { id: number; reason: string }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/remote/bundle") res.end(JSON.stringify({ callId: 7, stdin: "", mounts: [], mcpServers: [], tier: "small", hints: { claude: { args: [] } } }));
      else if (req.url === "/api/remote/release") { releases.push({ id: 0, reason: String(JSON.parse(body).reason) }); res.end("{}"); }
      else res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\necho '2.1.323 (Claude Code)'\n");
  chmodSync(bin, 0o755);
  // The runner's own state lives under XDG dirs of this test (and a HOME with no legacy directory), restored after.
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.HOME = join(dir, "home");
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  const leaseDir = join(dir, "config", "autocraft-runner", "leases");
  const writeLease = (id: number, pins: Record<string, string>) => {
    mkdirSync(leaseDir, { recursive: true });
    writeFileSync(join(leaseDir, `${id}.json`), JSON.stringify({ secret: `s${id}`, title: `job ${id}`, requiredHelper: "1.0.0", server: base, claimedAt: Date.now(), pins }));
  };
  const cfg = { claudeBin: bin, claudeToken: "test-token" } as never;
  try {
    // The owner moved small from haiku (the call's claim) to opus: the runner has opus, not the pinned model, so the call goes back.
    writeLease(41, { small: "opus" });
    const moved = await helper.runLease(cfg, 41, {});
    assert.equal(moved.state, "released");
    assert.equal(moved.noStrike, true, "a lease that goes back for the owner's tiers is not counted against the runner");
    assert.match(releases.at(-1)!.reason, /the small tier runs haiku now, not the opus its call was claimed for/);
    assert.equal(existsSync(join(leaseDir, "41.json")), false, "the released lease is dropped");

    // The owner took small away since the claim: the runner runs no model for it, which is also a mismatch.
    mkdirSync(join(dir, "cache", "autocraft-runner"), { recursive: true });
    writeFileSync(join(dir, "cache", "autocraft-runner", "status.json"), JSON.stringify({ serverTiers: { small: null } }));
    writeLease(42, { small: "haiku" });
    const taken = await helper.runLease(cfg, 42, {});
    assert.equal(taken.state, "released");
    assert.match(releases.at(-1)!.reason, /the small tier runs no model now, not the haiku/);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((r) => server.close(() => r()));
  }
});
