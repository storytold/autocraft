// The worker tools (worker_*, phase 1 of issue #2386, a shadow pilot): a work token reaches the read tools and the worker tools
// only, over HTTP; a claim takes a tracked repo the caller may write, and its eligibility is read in the claim's write; a lease is
// owner-bound, expires without a write, is taken over under a larger fencing token, and submits as data that publishes nothing;
// revoking the credential, or ending its login's tokens, ends its leases; the operator's switch (off by default) stops new claims.
// A repo takes claims only once it is opted in (the worker_lane setting, off by default), read in the claim's write. The HTTP
// tests drive the same routes a connector and the dashboard use: the lifecycle over /mcp, and the opt-in over /api.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { addLogin, removeLogin, setRole } from "../src/access.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import type { McpEnv } from "../src/dash/mcp/index.ts";
import { workerTool } from "../src/dash/mcp/work.ts";
import { createToken, endTokens, pruneTokens, revokeToken } from "../src/dash/mcp/tokens.ts";
import { sha256hex } from "../src/dash/server/crypto.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { HttpError } from "../src/dash/server/util.ts";
import type { User } from "../src/dash/types.ts";
import { PERM_READ_TTL, savePermissions } from "../src/data/access/index.ts";
import { clearRepoLimit, setRepoLimit } from "../src/data/access/limits.ts";
import { removeTrackedRepo } from "../src/data/control/repos.ts";
import { startServer, WORK_BODY_LIMIT } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { REPO_SETTINGS, settingKey, writeSetting } from "../src/data/control/settings.ts";
import { PATCH_MAX_BYTES } from "../src/worker/patch.ts";
import { claimUnit, heartbeat, release, setWorkerLane, snapshotUnit, statusOf, submit, unitName, WORK_LEASE_MS, type Clock, type Holder, type Unit } from "../src/work/leases.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { grantWrite } from "./helpers/writers.ts";
import { ownersOnly, TEST_OWNER, trackRepo } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "mcp-work-"));
const permsFile = join(dir, "perms.json");
writeFileSync(permsFile, "{}");
const db = await connectDb(join(dir, "dash.db"));
const provider = new FakeProvider(permsFile);
// The id GitHub would give a login: the one the fake provider signs it in with (admin.test.ts does the same).
const githubUserId = async (l: string): Promise<number> => {
  const id = 5000 + l.length;
  provider.ids.set(l.toLowerCase(), id);
  return id;
};
const server = await startServer({
  config: loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: join(dir, "dash.db"), AUTOCRAFT_DEV_PERMS: permsFile }),
  db, provider, routes: apiRoutes({ githubUserId }),
});
after(async () => {
  await server.close();
  await db.close();
});
ownersOnly({ app: TEST_OWNER, elsewhere: TEST_OWNER, shelf: TEST_OWNER, racing: TEST_OWNER });
// Every repo the claims below take is tracked: a claim is refused for an untracked one (the admission check).
const CLAIMED_REPOS = ["app", "elsewhere", "expire", "fence", "race", "racing", "revoke", "shelf", "sweep", "switch", "switch-default"];
for (const r of CLAIMED_REPOS) await trackRepo(db, r);
// The repos the direct claims below use are opted in, as an operator's switch leaves them; `elsewhere` stays closed (the default).
const laneKey = (repo: string): string => settingKey(REPO_SETTINGS.workerLane.name, repo);
for (const r of ["app", "expire", "fence", "revoke", "sweep", "switch"]) await writeSetting(db, laneKey(r), "on");
// The items the claims below take: open issues, numbers 1 to 200 in each repo a test claims (the tests after them seed their own).
await db.run(db.k.insertInto("items").values(CLAIMED_REPOS.flatMap((repo) => Array.from({ length: 200 }, (_, i) => ({ repo, number: i + 1, kind: "issue", state: "OPEN" })))));

const HOUR = 3_600_000;
/** A clock that reads `ms` at every reading: a lease call's begin and commit clock, both set by the test. */
const fixed = (ms: number): Clock => () => ms;
/** A clock that reads the given instants in turn, then the last again: a call's begin reading, then its commit reading. */
const ticks = (...ms: number[]): Clock => {
  let i = 0;
  return () => ms[Math.min(i++, ms.length - 1)]!;
};
const REPO = `${TEST_OWNER}/app`; // the home owner's tracked repo
type Tok = { id: number; login: string; token: string; expiresAt: string };
let seq = 0;
/** A work token and the login it acts as. Each token gets its own login. */
async function tokenOf(o: { role?: "operator" | "maintainer" | "viewer"; write?: boolean } = {}): Promise<Tok> {
  const login = `worker${++seq}`;
  await addLogin(db, "cli", login, o.role ?? "maintainer", null);
  // A login writes every repo the claims take (so a claim's write check passes), or `elsewhere` only when `write` is false: it
  // authenticates, and has no write on `app`.
  await grantWrite(db, login, o.write === false ? ["elsewhere"] : CLAIMED_REPOS);
  const made = await createToken(db, login, "worker", { canWork: true }, null);
  return { id: made.row.id, login, token: made.token!, expiresAt: made.row.expiresAt };
}
const who = (t: Tok): Holder => ({ tokenId: t.id, login: t.login });
const unitOf = (repo: string, number: number): Unit => ({ repo, number });
/** A PR head: a git object id of 40 hex digits, from a short tag (a PR's head must be one, or its claim is refused). */
const oid = (tag: string): string => tag.padStart(40, "0");
const setHead = async (number: number, head: string): Promise<void> => {
  await db.run(db.k.updateTable("items").set({ head_oid: head }).where("repo", "=", "app").where("number", "=", number));
};
/** Sets when GitHub last confirmed a login's permission on a repo. savePermissions never moves it back, so an old one is set here. */
const setChecked = async (login: string, repo: string, at: string): Promise<void> => {
  await db.run(db.k.updateTable("repo_permissions").set({ checked_at: at }).where("login", "=", login).where("repo", "=", repo));
};

type Json = any; // a JSON-RPC reply, read by the assertions below
/** One JSON-RPC message over HTTP, as a connector sends it. */
async function post(token: string | null, method: string, params?: unknown): Promise<{ status: number; body: Json }> {
  const r = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
/** A tools/call's result. A refusal the tool throws comes back as a JSON-RPC error: it reads here as an error result with its message. */
const call = async (token: string, name: string, args: unknown): Promise<Json> => {
  const { body } = await post(token, "tools/call", { name, arguments: args });
  return body.result ?? { isError: true, content: [{ text: body.error?.message ?? "" }] };
};
const textOf = (r: Json): string => r.content[0].text as string;
/** A message sent as given bytes, for the size limit: the body is the caller's, not rebuilt. */
async function postRaw(token: string, body: string): Promise<{ status: number; body: Json }> {
  const r = await fetch(`${server.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body });
  return { status: r.status, body: await r.json().catch(() => null) };
}
/** One item row, for a test's own unit (an issue, or a PR with its head). */
async function seedItem(repo: string, number: number, o: { kind?: "issue" | "pr"; state?: string; head?: string | null } = {}): Promise<void> {
  await db.run(db.k.insertInto("items").values({ repo, number, kind: o.kind ?? "issue", state: o.state ?? "OPEN", head_oid: o.head ?? null }));
}
const leaseRowsOf = async (repo: string, number: number) => await db.all(db.k.selectFrom("worker_leases").selectAll().where("repo", "=", repo).where("number", "=", number));
const listed = async (token: string): Promise<{ name: string; annotations: { readOnlyHint: boolean } }[]> => (await post(token, "tools/list")).body.result.tools;
const field = (text: string, label: string): string => new RegExp(`${label}: (\\S+)`).exec(text)![1]!;
const leaseId = (text: string): number => Number(/^Lease (\d+) on/.exec(text)![1]);
const leaseRow = async (id: number) => await db.get(db.k.selectFrom("worker_leases").selectAll().where("id", "=", id));
const countOf = async (table: "effects" | "worker_submissions" | "worker_leases"): Promise<number> => Number((await db.get(db.k.selectFrom(table).select((eb) => eb.fn.countAll().as("n"))))?.n ?? 0);
const auditOf = async (target: string): Promise<{ action: string; details: string | null }[]> => (await db.all(db.k.selectFrom("audit").select(["action", "details"]).where("target", "=", target))) as never;

/** A valid git-format patch of about `bytes` bytes: one new text file, the way a build task's patch is checked. */
function patchOf(bytes: number): string {
  const head = "diff --git a/notes.txt b/notes.txt\nnew file mode 100644\n--- /dev/null\n+++ b/notes.txt\n";
  const line = `+${"x".repeat(99)}\n`;
  const n = Math.ceil((bytes - head.length) / line.length);
  return `${head}@@ -0,0 +1,${n} @@\n${line.repeat(n)}`;
}

test("the switch is off until an operator turns it on, and a claim while it is off writes nothing", async () => {
  const t = await tokenOf();
  assert.deepEqual(await claimUnit(db, who(t), unitOf("switch-default", 1), "explore"), { ok: false, reason: "off" });
  await writeSetting(db, "worker_claims", "on");
});

test("a work token is offered every read tool and the worker tools, no other write tool, and a command is refused", async () => {
  const t = await tokenOf();
  const tools = await listed(t.token);
  const names = tools.map((x) => x.name);
  for (const n of ["worker_claim", "worker_submit", "list_repos", "my_items", "get_merge_report", "list_prompts"]) assert.ok(names.includes(n), `${n} is offered`);
  for (const x of tools) if (!x.annotations.readOnlyHint) assert.ok(x.name.startsWith("worker_"), `${x.name} writes, so only the worker tools may be offered`);
  for (const n of ["command", "revoke_token", "create_token", "set_my_settings", "edit_prompt", "workspace_open", "next_task"]) assert.ok(!names.includes(n), `${n} is not offered`);

  for (const n of ["command", "revoke_token", "set_my_settings", "edit_prompt", "create_token"]) {
    const r = await call(t.token, n, {});
    assert.equal(r.isError, true, `${n} is refused`);
    assert.match(textOf(r), /work scope/);
  }
  assert.equal((await post(t.token, "tools/list")).status, 200, "the token still stands after the refused calls");
});

test("a credential without the work scope gets no worker tool; a work token cannot also send commands; a work token ends before a connector token", async () => {
  const t = await tokenOf();
  const plain = await createToken(db, t.login, "plain", {}, null);
  assert.ok(!(await listed(plain.token!)).some((x) => x.name.startsWith("worker_")));
  assert.equal((await call(plain.token!, "worker_claim", { repo: REPO, number: 7, purpose: "explore" })).isError, true);

  await addLogin(db, "cli", "mia-both", "maintainer", null);
  await assert.rejects(createToken(db, "mia-both", "both", { canWork: true, canAnswer: true }, null), /cannot also send commands/);
  assert.ok(Date.parse(t.expiresAt) < Date.parse(plain.row.expiresAt), "a work token ends before a connector token");
});

test("worker_claim takes a tracked repo the caller may write; an untracked repo, a read-only login and a viewer take nothing", async () => {
  const a = await tokenOf();
  const ok = await call(a.token, "worker_claim", { repo: REPO, number: 11, purpose: "explore" });
  assert.equal(ok.isError, undefined, textOf(ok));

  const untracked = await call(a.token, "worker_claim", { repo: "other/repo", number: 11, purpose: "explore" });
  assert.equal(untracked.isError, true);
  assert.match(textOf(untracked), /not a repository AutoCraft tracks/);

  const readOnly = await tokenOf({ write: false });
  const noWrite = await call(readOnly.token, "worker_claim", { repo: REPO, number: 12, purpose: "explore" });
  assert.equal(noWrite.isError, true);
  assert.match(textOf(noWrite), /no write access/);

  const viewer = await tokenOf({ role: "viewer" });
  const v = await post(viewer.token, "tools/call", { name: "worker_claim", arguments: { repo: REPO, number: 13, purpose: "explore" } });
  assert.ok(v.status === 401 || v.body.result?.isError === true, "a viewer's token takes no unit");
});

test("a live lease refuses another claim and another token's calls; the holder's calls work; the holder sees its lease and others see none", async () => {
  const a = await tokenOf();
  const b = await tokenOf();
  const claim = await call(a.token, "worker_claim", { repo: REPO, number: 9, purpose: "explore" });
  assert.equal(claim.isError, undefined);
  const lease = leaseId(textOf(claim));
  const secret = field(textOf(claim), "secret");
  assert.ok(secret.startsWith("wkl_"));

  const second = await call(b.token, "worker_claim", { repo: REPO, number: 9, purpose: "test" });
  assert.equal(second.isError, true, "a second claim is refused while the first is live");
  assert.match(textOf(second), /held by a live lease/);

  assert.equal((await call(b.token, "worker_heartbeat", { lease, secret })).isError, true, "another token cannot use the lease, even with its secret");
  assert.equal((await call(a.token, "worker_heartbeat", { lease, secret: "wkl_nope" })).isError, true, "a wrong secret is refused");
  assert.equal((await call(a.token, "worker_heartbeat", { lease, secret, progress: "reading the tree" })).isError, undefined);

  const status = JSON.parse(/\{[\s\S]*\}/.exec(textOf(await call(a.token, "worker_status", {})))![0]!);
  assert.equal(status.mine.length, 1);
  assert.equal(status.mine[0].state, "active");
  assert.equal(status.mine[0].progress, "reading the tree");
  const others = JSON.parse(/\{[\s\S]*\}/.exec(textOf(await call(b.token, "worker_status", {})))![0]!);
  assert.deepEqual(others.mine, [], "a token sees only its own leases");
  assert.ok(!(await auditOf(unitName({ repo: "app", number: 9 }))).some((x) => x.details?.includes(secret)), "the audit never holds the secret");
});

test("an expired lease writes nothing when its holder calls; the next claim takes the unit over, and the old holder is refused after", async () => {
  const old = await tokenOf();
  const next = await tokenOf();
  const t0 = Date.now() + HOUR;
  const unit = unitOf("expire", 3);
  const first = await claimUnit(db, who(old), unit, "explore", fixed(t0));
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const before = await leaseRow(first.lease);
  const auditBefore = (await auditOf(unitName(unit))).length;

  const late = t0 + WORK_LEASE_MS + 1;
  assert.deepEqual(await heartbeat(db, who(old), first.lease, first.secret, "late", fixed(late)), { ok: false, reason: "expired" });
  assert.deepEqual(await submit(db, who(old), first.lease, first.secret, { summary: "late", patch: null }, fixed(late)), { ok: false, reason: "expired" });
  assert.deepEqual(await release(db, who(old), first.lease, first.secret, "late", fixed(late)), { ok: false, reason: "expired" });
  assert.deepEqual(await leaseRow(first.lease), before, "the expired lease is untouched");
  assert.equal((await auditOf(unitName(unit))).length, auditBefore, "no audit entry for the refused calls");

  const taken = await claimUnit(db, who(next), unit, "explore", fixed(late));
  assert.equal(taken.ok, true);
  if (!taken.ok) return;
  assert.equal(taken.requeued, true, "the unit was requeued");
  assert.ok(taken.lease > first.lease, "the new lease's fencing token is larger");
  assert.equal((await leaseRow(first.lease))!.state, "expired", "the old lease is ended by the takeover");

  assert.deepEqual(await heartbeat(db, who(old), first.lease, first.secret, null, fixed(late + 1)), { ok: false, reason: "ended" }, "the old holder is refused after the takeover");
  assert.deepEqual(await submit(db, who(old), first.lease, first.secret, { summary: "stale", patch: null }, fixed(late + 1)), { ok: false, reason: "ended" });
  assert.equal((await heartbeat(db, who(next), taken.lease, taken.secret, null, fixed(late + 1))).ok, true, "the new holder is live");
});

test("fencing: a stale holder's submission is refused, and only the live holder's is stored", async () => {
  const old = await tokenOf();
  const next = await tokenOf();
  const t0 = Date.now() + HOUR;
  const unit = unitOf("fence", 9);
  const first = await claimUnit(db, who(old), unit, "fix-draft", fixed(t0));
  const late = t0 + WORK_LEASE_MS + 1;
  const taken = await claimUnit(db, who(next), unit, "fix-draft", fixed(late));
  assert.ok(first.ok && taken.ok);
  if (!first.ok || !taken.ok) return;
  assert.equal((await submit(db, who(old), first.lease, first.secret, { summary: "stale result", patch: null }, fixed(late))).ok, false);
  assert.equal((await submit(db, who(next), taken.lease, taken.secret, { summary: "live result", patch: null }, fixed(late + 1))).ok, true);
  const stored = await db.all(db.k.selectFrom("worker_submissions").select(["lease_id", "summary"]).where("lease_id", "in", [first.lease, taken.lease]));
  assert.deepEqual(stored.map((s) => [Number(s.lease_id), s.summary]), [[taken.lease, "live result"]], "only the live holder's submission is stored");
});

test("shadow: a submission is stored as data and publishes nothing; a symlink patch and one over 1 MiB are refused; one of 200 KiB is stored", async () => {
  const t = await tokenOf();
  const claim = await call(t.token, "worker_claim", { repo: REPO, number: 20, purpose: "reproduce" });
  const lease = leaseId(textOf(claim));
  const secret = field(textOf(claim), "secret");
  const outbox = await countOf("effects");
  const stored = await countOf("worker_submissions");

  const symlink = "diff --git a/x b/x\nnew file mode 120000\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+../../etc/passwd\n";
  const refused = await call(t.token, "worker_submit", { lease, secret, summary: "link", patch: symlink });
  assert.equal(refused.isError, true, "a symlink patch is refused");
  assert.equal(await countOf("worker_submissions"), stored, "a refused patch is not stored");

  const big = await call(t.token, "worker_submit", { lease, secret, summary: "big", patch: patchOf(1024 * 1024 + 4096) });
  assert.equal(big.isError, true, "a patch over 1 MiB is refused");
  assert.match(textOf(big), /1 MiB|1048576/, "the refusal names the limit");
  assert.equal(await countOf("worker_submissions"), stored, "an oversize patch is not stored");

  const tooBig = await post(t.token, "tools/call", { name: "worker_submit", arguments: { lease, secret, summary: "huge", patch: patchOf(7 * 1024 * 1024) } });
  assert.equal(tooBig.status, 413, "a body over the work token's limit is refused at the HTTP layer");

  const medium = patchOf(200 * 1024); // over the 64 KiB a plain MCP message is allowed
  const ok = await call(t.token, "worker_submit", { lease, secret, summary: "reproduced it", patch: medium });
  assert.equal(ok.isError, undefined, textOf(ok));
  assert.match(textOf(ok), /nothing is published/);
  assert.equal(await countOf("worker_submissions"), stored + 1, "the submission is stored");
  assert.equal(await countOf("effects"), outbox, "no GitHub write was queued: the effects outbox did not grow");
  const row = await db.get(db.k.selectFrom("worker_submissions").select(["state", "patch"]).orderBy("id", "desc").limit(1));
  assert.equal(row!.state, "stored");
  assert.equal(row!.patch, medium, "the patch is kept as submitted");
  assert.equal((await leaseRow(lease))!.state, "submitted");
});

test("revoking a credential ends its live leases in the same write, so the unit is free at once", async () => {
  const t = await tokenOf();
  const unit = unitOf("revoke", 4);
  const claim = await claimUnit(db, who(t), unit, "explore");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  assert.equal(await revokeToken(db, t.login, t.id, "connector"), true);
  assert.equal((await leaseRow(claim.lease))!.state, "revoked");
  assert.deepEqual(await heartbeat(db, who(t), claim.lease, claim.secret, null), { ok: false, reason: "ended" }, "a revoked credential's lease is refused");
  assert.equal((await claimUnit(db, who(await tokenOf()), unit, "explore")).ok, true, "the unit is free after the revoke");
});

test("ending a login's tokens (its removal, or its session revoked) ends their live leases in the same write", async () => {
  const t = await tokenOf();
  const unit = unitOf("sweep", 1);
  const claim = await claimUnit(db, who(t), unit, "explore");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  assert.equal(await endTokens(db, t.login), 1);
  assert.equal((await leaseRow(claim.lease))!.state, "revoked");
  assert.equal((await claimUnit(db, who(await tokenOf()), unit, "explore")).ok, true, "the unit is free after the sweep");
});

test("eligibility is read in the claim's write: a credential revoked, or a login demoted, before the write takes nothing", async () => {
  const gone = await tokenOf();
  assert.equal(await revokeToken(db, gone.login, gone.id, "connector"), true);
  assert.deepEqual(await claimUnit(db, who(gone), unitOf("race", 1), "explore"), { ok: false, reason: "ineligible" });

  const demoted = await tokenOf();
  await setRole(db, "cli", demoted.login, "viewer");
  assert.deepEqual(await claimUnit(db, who(demoted), unitOf("race", 2), "explore"), { ok: false, reason: "ineligible" });

  const rows = await db.all(db.k.selectFrom("worker_leases").select("id").where("repo", "=", "race"));
  assert.equal(rows.length, 0, "no lease was written for either refused claim");
});

test("the operator's switch refuses new claims; the live holder still heartbeats and submits", async () => {
  const t = await tokenOf();
  const unit = unitOf("switch", 5);
  const claim = await claimUnit(db, who(t), unit, "test");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  await writeSetting(db, "worker_claims", "off");
  const refused = await claimUnit(db, who(await tokenOf()), unitOf("switch", 6), "test");
  assert.deepEqual(refused, { ok: false, reason: "off" });
  assert.equal((await heartbeat(db, who(t), claim.lease, claim.secret, null)).ok, true, "a live holder still heartbeats");
  await writeSetting(db, "worker_claims", "on");
  assert.equal((await claimUnit(db, who(await tokenOf()), unitOf("switch", 6), "test")).ok, true, "claims resume when the switch is on");
});

const past = (): string => new Date(Date.now() - 1000).toISOString();
const leasesIn = async (repo: string) => await db.all(db.k.selectFrom("worker_leases").select(["id", "state"]).where("repo", "=", repo));

test("a repo is closed to claims until an operator opts it in: a claim there writes nothing, the opt-in is per repo, and status lists the open repos", async () => {
  const t = await tokenOf({ write: false }); // writes `elsewhere` only
  const refused = await call(t.token, "worker_claim", { repo: "elsewhere", number: 1, purpose: "explore" });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /not opted in to worker claims/);
  assert.deepEqual(await leasesIn("elsewhere"), [], "no lease was written");
  assert.deepEqual(await claimUnit(db, who(t), unitOf("elsewhere", 2), "explore"), { ok: false, reason: "lane-off" });

  assert.equal(await setWorkerLane(db, "op", "elsewhere", true), true);
  assert.equal(await setWorkerLane(db, "op", "elsewhere", true), false, "opting in twice changes nothing");
  assert.equal((await call(t.token, "worker_claim", { repo: "elsewhere", number: 1, purpose: "explore" })).isError, undefined, "the opted-in repo takes a claim");
  assert.deepEqual(await claimUnit(db, who(t), unitOf("shelf", 1), "explore"), { ok: false, reason: "lane-off" }, "another repo's opt-in does not open this one");

  const status = JSON.parse(/\{[\s\S]*\}/.exec(textOf(await call(t.token, "worker_status", {})))![0]!);
  assert.ok(status.lanes.includes("elsewhere"), "status names the opted-in repo");
  assert.ok(!status.lanes.includes("shelf"), "and not the closed one");

  const held = await claimUnit(db, who(t), unitOf("elsewhere", 3), "test");
  assert.ok(held.ok);
  if (!held.ok) return;
  assert.equal(await setWorkerLane(db, "op", "elsewhere", false), true);
  assert.deepEqual(await claimUnit(db, who(await tokenOf()), unitOf("elsewhere", 4), "test"), { ok: false, reason: "lane-off" }, "a closed repo takes no new claim");
  assert.equal((await heartbeat(db, who(t), held.lease, held.secret, null)).ok, true, "a live holder still heartbeats after the opt-out");
  assert.ok((await auditOf("elsewhere")).some((x) => x.action === "worker-lane-setting"), "the opt-in is audited");
  await assert.rejects(setWorkerLane(db, "op", "not-tracked", true), /not tracked/);
});

/** A dashboard session as a browser keeps it: the sign-in cookie, and the CSRF token the API's writes send (admin.test.ts's client). */
class Session {
  jar = new Map<string, string>();
  csrf = "";
  async send(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; location: string | null; json: Json }> {
    const headers: Record<string, string> = { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "), accept: "application/json" };
    if (method === "POST") headers["x-csrf-token"] = this.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    const init: RequestInit = { method, headers, redirect: "manual" };
    if (body !== undefined) init.body = JSON.stringify(body);
    const r = await fetch(new URL(path, server.url), init);
    for (const c of r.headers.getSetCookie()) {
      const [kv] = c.split(";");
      this.jar.set(kv!.slice(0, kv!.indexOf("=")), kv!.slice(kv!.indexOf("=") + 1));
    }
    this.csrf = r.headers.get("x-csrf-token") ?? this.csrf;
    const text = await r.text();
    return { status: r.status, location: r.headers.get("location"), json: text ? JSON.parse(text) : undefined };
  }
}
async function signedIn(login: string): Promise<Session> {
  const s = new Session();
  const start = await s.send("GET", "/auth/signin?return_to=/");
  const auth = await s.send("GET", `${start.location}&login=${login}`);
  const done = await s.send("GET", auth.location!);
  assert.equal(done.status, 303, `sign-in of ${login}`);
  await s.send("GET", "/api/me");
  return s;
}

test("the opt-in over HTTP: a maintainer with write access opts a tracked repo in and out; the repo list shows it; a viewer, a maintainer without write, or a bad body is refused", async () => {
  await addLogin(db, "cli", "lane-maint", "maintainer", null);
  await grantWrite(db, "lane-maint", ["shelf"]);
  await addLogin(db, "cli", "lane-view", "viewer", null);
  await addLogin(db, "cli", "lane-other", "maintainer", null);
  await grantWrite(db, "lane-other", ["elsewhere"]);
  const maint = await signedIn("lane-maint");
  const view = await signedIn("lane-view");
  const other = await signedIn("lane-other");
  const path = "/api/repos/worker-lane";

  assert.equal((await view.send("POST", path, { name: "shelf", on: true })).status, 403, "a viewer cannot");
  assert.equal((await other.send("POST", path, { name: "shelf", on: true })).status, 403, "a maintainer without write to the repo cannot");
  assert.equal((await maint.send("POST", path, { name: "shelf", on: "yes" })).status, 400, "on must be true or false");
  assert.equal((await maint.send("POST", path, { name: "shelf" })).status, 400, "on is required");
  assert.equal((await maint.send("POST", path, { name: "not-tracked", on: true })).status, 404, "an untracked repo is not found");

  const on = await maint.send("POST", path, { name: "shelf", on: true });
  assert.equal(on.status, 200);
  assert.equal(on.json.workerLane, true, "the reply is the repo as the page shows it");
  assert.equal((await maint.send("POST", path, { name: "shelf", on: true })).status, 409, "already on is refused, nothing changes");
  const list = (await maint.send("GET", "/api/repos/all")).json as { name: string; workerLane: boolean }[];
  assert.equal(list.find((r) => r.name === "shelf")?.workerLane, true, "the repo list shows the opt-in");

  const off = await maint.send("POST", path, { name: "shelf", on: false });
  assert.equal(off.json.workerLane, false);
  assert.equal((await other.send("POST", path, { name: "shelf", on: false })).status, 403, "the same rule turns it off");
  assert.ok((await auditOf("shelf")).filter((x) => x.action === "worker-lane-setting").length >= 2, "each change is audited");
});

test("the lease lifecycle over HTTP: claim, heartbeat, submit; the ended lease refuses every later call and writes nothing", async () => {
  const t = await tokenOf();
  const claim = await call(t.token, "worker_claim", { repo: REPO, number: 31, purpose: "fix-draft" });
  assert.equal(claim.isError, undefined, textOf(claim));
  const lease = leaseId(textOf(claim));
  const secret = field(textOf(claim), "secret");
  assert.equal((await call(t.token, "worker_heartbeat", { lease, secret, progress: "reading" })).isError, undefined);
  const sub = await call(t.token, "worker_submit", { lease, secret, summary: "done", patch: "" });
  assert.equal(sub.isError, undefined, textOf(sub));
  assert.equal((await leaseRow(lease))!.state, "submitted");
  const stored = await db.get(db.k.selectFrom("worker_submissions").select("patch").where("lease_id", "=", lease));
  assert.equal(stored?.patch ?? null, null, "an empty patch is no patch");

  const audits = (await auditOf(unitName({ repo: "app", number: 31 }))).length;
  const before = await leaseRow(lease);
  for (const [name, args] of [["worker_heartbeat", { lease, secret }], ["worker_release", { lease, secret }], ["worker_submit", { lease, secret, summary: "again" }]] as const) {
    const r = await call(t.token, name, args);
    assert.equal(r.isError, true, `${name} after the end is refused`);
    assert.match(textOf(r), /has ended/);
  }
  assert.deepEqual(await leaseRow(lease), before, "the ended lease is untouched");
  assert.equal((await auditOf(unitName({ repo: "app", number: 31 }))).length, audits, "no audit entry for the refused calls");
});

test("an expired lease over HTTP: its holder's call is refused and writes nothing; the next claim takes the unit over and the old holder stays refused", async () => {
  const old = await tokenOf();
  const next = await tokenOf();
  const claim = await call(old.token, "worker_claim", { repo: REPO, number: 32, purpose: "reproduce" });
  const lease = leaseId(textOf(claim));
  const secret = field(textOf(claim), "secret");
  await db.run(db.k.updateTable("worker_leases").set({ expires_at: past() }).where("id", "=", lease));
  const before = await leaseRow(lease);

  const late = await call(old.token, "worker_heartbeat", { lease, secret, progress: "late" });
  assert.equal(late.isError, true);
  assert.match(textOf(late), /expired/);
  assert.deepEqual(await leaseRow(lease), before, "the expired lease is untouched");

  const taken = await call(next.token, "worker_claim", { repo: REPO, number: 32, purpose: "reproduce" });
  assert.equal(taken.isError, undefined, textOf(taken));
  assert.match(textOf(taken), /taken over/);
  assert.ok(leaseId(textOf(taken)) > lease, "the new lease has the larger fencing token");
  assert.equal((await leaseRow(lease))!.state, "expired");

  const stale = await call(old.token, "worker_submit", { lease, secret, summary: "stale" });
  assert.equal(stale.isError, true);
  assert.match(textOf(stale), /has ended/);
});

test("a revoked credential is refused over HTTP at once; its lease ends, and the unit is free to claim", async () => {
  const t = await tokenOf();
  const claim = await call(t.token, "worker_claim", { repo: REPO, number: 33, purpose: "explore" });
  const lease = leaseId(textOf(claim));
  const secret = field(textOf(claim), "secret");
  assert.equal(await revokeToken(db, t.login, t.id, "connector"), true);

  const r = await post(t.token, "tools/call", { name: "worker_heartbeat", arguments: { lease, secret } });
  assert.equal(r.status, 401, "the revoked token is no longer accepted");
  assert.equal((await leaseRow(lease))!.state, "revoked");
  const next = await tokenOf();
  assert.equal((await call(next.token, "worker_claim", { repo: REPO, number: 33, purpose: "explore" })).isError, undefined, "the unit is free");
});

test("pruning a credential past its expiry ends its live leases in the same write; a live credential's lease stays live", async () => {
  const gone = await tokenOf();
  const kept = await tokenOf();
  const g = await claimUnit(db, who(gone), unitOf("sweep", 7), "explore");
  const k = await claimUnit(db, who(kept), unitOf("sweep", 8), "explore");
  assert.ok(g.ok && k.ok);
  if (!g.ok || !k.ok) return;
  await db.run(db.k.updateTable("mcp_tokens").set({ expires_at: past() }).where("id", "=", gone.id));

  assert.deepEqual(await pruneTokens(db), [], "no restricted runner login went");
  assert.equal(await db.get(db.k.selectFrom("mcp_tokens").select("id").where("id", "=", gone.id)) ?? null, null, "the expired credential is deleted");
  assert.equal((await leaseRow(g.lease))!.state, "revoked", "its lease ended with it");
  assert.equal((await leaseRow(k.lease))!.state, "active", "the live credential's lease is untouched");
  assert.ok((await auditOf(unitName(unitOf("sweep", 7)))).some((x) => x.action === "worker-revoke"), "the end is audited");
});

test("two claims of one unit at once: one takes it, the other is refused, and one lease is written", async () => {
  const a = await tokenOf();
  const b = await tokenOf();
  const [x, y] = await Promise.all([claimUnit(db, who(a), unitOf("app", 51), "explore"), claimUnit(db, who(b), unitOf("app", 51), "explore")]);
  assert.equal([x, y].filter((r) => r.ok).length, 1, "exactly one claim wins");
  assert.deepEqual([x, y].find((r) => !r.ok), { ok: false, reason: "held" });
  assert.equal((await db.all(db.k.selectFrom("worker_leases").select("id").where("repo", "=", "app").where("number", "=", 51))).length, 1);
});

test("an opt-out racing a claim: the claim lands only while the repo is still open, and a refused claim writes nothing", async () => {
  assert.equal(await setWorkerLane(db, "op", "racing", true), true);
  const t = await tokenOf();
  const [claim, closed] = await Promise.all([claimUnit(db, who(t), unitOf("racing", 1), "explore"), setWorkerLane(db, "op", "racing", false)]);
  assert.equal(closed, true);
  const rows = await leasesIn("racing");
  if (claim.ok) assert.equal(rows.length, 1, "a claim that landed is one lease");
  else {
    assert.deepEqual(claim, { ok: false, reason: "lane-off" });
    assert.equal(rows.length, 0, "a refused claim wrote nothing");
  }
});

test("empty, null and invalid arguments are refused for every worker tool, with nothing written and the live lease untouched", async () => {
  const t = await tokenOf();
  const ok = await call(t.token, "worker_claim", { repo: REPO, number: 61, purpose: "explore" });
  const lease = leaseId(textOf(ok));
  const secret = field(textOf(ok), "secret");
  const leasesBefore = await countOf("worker_leases");
  const subsBefore = await countOf("worker_submissions");
  const refused: [string, unknown, RegExp][] = [
    ["worker_claim", null, /repo/],
    ["worker_claim", [], /arguments must be an object/],
    ["worker_claim", { repo: "", number: 62, purpose: "explore" }, /repo/],
    ["worker_claim", { repo: REPO, number: 0, purpose: "explore" }, /item number/],
    ["worker_claim", { repo: REPO, number: "62", purpose: "explore" }, /item number/],
    ["worker_claim", { repo: REPO, number: 62.5, purpose: "explore" }, /item number/],
    ["worker_claim", { repo: REPO, number: 62, purpose: "" }, /purpose/],
    ["worker_claim", { repo: REPO, number: 62, purpose: "explore", extra: 1 }, /unknown argument "extra"/],
    ["worker_heartbeat", { lease: 0, secret }, /lease/],
    ["worker_heartbeat", { lease: "1", secret }, /lease/],
    ["worker_heartbeat", { lease, secret: "" }, /secret/],
    ["worker_heartbeat", { lease, secret, progress: "x".repeat(201) }, /progress/],
    ["worker_release", { lease, secret, reason: "x".repeat(201) }, /reason/],
    ["worker_submit", { lease, secret, summary: "   " }, /summary/],
    ["worker_submit", { lease, secret, summary: "ok", patch: 5 }, /patch/],
  ];
  for (const [name, args, re] of refused) {
    const r = await call(t.token, name, args);
    assert.equal(r.isError, true, `${name} ${JSON.stringify(args)} is refused`);
    assert.match(textOf(r), re);
  }
  assert.equal(await countOf("worker_leases"), leasesBefore, "no lease was written");
  assert.equal(await countOf("worker_submissions"), subsBefore, "no submission was stored");
  assert.equal((await leaseRow(lease))!.state, "active", "the live lease is untouched");
});

test("a demoted holder's lease ends at its next call: heartbeat and submit are refused, nothing is stored, and the unit is free", async () => {
  const t = await tokenOf();
  await setWorkerLane(db, "op", "elsewhere", true);
  const unit = unitOf("elsewhere", 50);
  const claim = await claimUnit(db, who(t), unit, "explore");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  await setRole(db, "cli", t.login, "viewer");
  assert.deepEqual(await heartbeat(db, who(t), claim.lease, claim.secret, "still going"), { ok: false, reason: "ended" }, "a demoted holder cannot keep its lease");
  assert.deepEqual(await submit(db, who(t), claim.lease, claim.secret, { summary: "late", patch: null }), { ok: false, reason: "ended" }, "nor hand a result over");
  assert.equal((await leaseRow(claim.lease))!.state, "revoked");
  assert.equal((await db.all(db.k.selectFrom("worker_submissions").select("id").where("lease_id", "=", claim.lease))).length, 0, "no submission was stored");
  assert.equal((await claimUnit(db, who(await tokenOf()), unit, "explore")).ok, true, "the unit is free for a new claim");
});

test("a claim takes over a lease whose holder was demoted, without waiting for its expiry", async () => {
  const t = await tokenOf();
  await setWorkerLane(db, "op", "elsewhere", true);
  const unit = unitOf("elsewhere", 51);
  const claim = await claimUnit(db, who(t), unit, "explore");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  await setRole(db, "cli", t.login, "viewer");
  const next = await claimUnit(db, who(await tokenOf()), unit, "explore");
  assert.equal(next.ok, true, "the unit is taken over at once, while the old lease is still within its expiry");
  if (!next.ok) return;
  assert.equal(next.requeued, true);
  assert.ok(next.lease > claim.lease, "under a larger fencing token");
  assert.equal((await leaseRow(claim.lease))!.state, "revoked");
  assert.deepEqual(await heartbeat(db, who(t), claim.lease, claim.secret, null), { ok: false, reason: "ended" }, "the demoted holder is refused after the takeover");
});

test("two opt-ins of one repo at once: one changes it, the other sees it already on", async () => {
  await setWorkerLane(db, "op", "elsewhere", false);
  const results = await Promise.all([setWorkerLane(db, "op", "elsewhere", true), setWorkerLane(db, "op", "elsewhere", true)]);
  assert.deepEqual([...results].sort(), [false, true]);
});


test("removing a login ends its live leases in the same write, so the unit is free at once", async () => {
  const t = await tokenOf();
  const unit = unitOf("sweep", 10);
  const claim = await claimUnit(db, who(t), unit, "explore");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  await removeLogin(db, "cli", t.login);
  assert.equal((await leaseRow(claim.lease))!.state, "revoked", "the removed login's lease is revoked, not left active");
  assert.deepEqual(await heartbeat(db, who(t), claim.lease, claim.secret, null), { ok: false, reason: "ended" }, "the removed holder is refused");
  assert.equal((await claimUnit(db, who(await tokenOf()), unit, "explore")).ok, true, "the unit is free after the removal");
});

test("a demoted holder's release is refused as ended, and its lease is revoked, as its other calls are", async () => {
  const t = await tokenOf();
  await setWorkerLane(db, "op", "elsewhere", true);
  const unit = unitOf("elsewhere", 53);
  const claim = await claimUnit(db, who(t), unit, "explore");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  await setRole(db, "cli", t.login, "viewer");
  assert.deepEqual(await release(db, who(t), claim.lease, claim.secret, "done"), { ok: false, reason: "ended" }, "a demoted holder's release is refused");
  assert.equal((await leaseRow(claim.lease))!.state, "revoked", "its lease is revoked at the call, not released");
});

test("admission: a repo withdrawn between the snapshot and the write takes nothing, and nothing is written", async () => {
  await trackRepo(db, "withdrawn");
  await writeSetting(db, laneKey("withdrawn"), "on");
  await seedItem("withdrawn", 1);
  const t = await tokenOf();
  await savePermissions(db, [{ login: t.login, repo: "withdrawn", permission: "write", checkedAt: "2999-01-01T00:00:00.000Z" }]);
  const unit = unitOf("withdrawn", 1);
  const snap = await snapshotUnit(db, t.login, unit);
  assert.equal(snap.tracked, true);
  assert.deepEqual(await removeTrackedRepo(db, "withdrawn", "cli"), true);
  assert.deepEqual(await claimUnit(db, who(t), unit, "explore", Date.now, { writable: true, snap }), { ok: false, reason: "untracked" });
  assert.deepEqual(await leaseRowsOf("withdrawn", 1), [], "no lease was written");
});

test("admission: a permission changed between the snapshot and the write takes nothing, even with a live write check that says yes", async () => {
  const t = await tokenOf();
  await seedItem("app", 420);
  const unit = unitOf("app", 420);
  const snap = await snapshotUnit(db, t.login, unit);
  await savePermissions(db, [{ login: t.login, repo: "app", permission: "read", checkedAt: "2999-01-01T00:00:00.000Z" }]);
  assert.deepEqual(await claimUnit(db, who(t), unit, "explore", Date.now, { writable: true, snap }), { ok: false, reason: "permission-changed" });
  assert.deepEqual(await leaseRowsOf("app", 420), []);
});

test("admission: a closed item, a moved head and a missing item each take nothing; the claim names the exact repo and number", async () => {
  const t = await tokenOf();
  await seedItem("app", 421, { state: "OPEN" });
  const closedSnap = await snapshotUnit(db, t.login, unitOf("app", 421));
  await db.run(db.k.updateTable("items").set({ state: "CLOSED" }).where("repo", "=", "app").where("number", "=", 421));
  assert.deepEqual(await claimUnit(db, who(t), unitOf("app", 421), "explore", Date.now, { writable: true, snap: closedSnap }), { ok: false, reason: "closed" });

  await db.run(db.k.updateTable("items").set({ state: "OPEN" }).where("repo", "=", "app").where("number", "=", 421));
  await seedItem("app", 422, { kind: "pr", head: oid("aaa111") });
  const movedSnap = await snapshotUnit(db, t.login, unitOf("app", 422));
  await setHead(422, oid("bbb222"));
  assert.deepEqual(await claimUnit(db, who(t), unitOf("app", 422), "fix-draft", Date.now, { writable: true, snap: movedSnap }), { ok: false, reason: "head-moved" });

  assert.deepEqual(await claimUnit(db, who(t), unitOf("app", 423), "explore"), { ok: false, reason: "no-item" }, "no item with that number");
  await seedItem("shelf", 424);
  assert.deepEqual(await claimUnit(db, who(t), unitOf("app", 424), "explore"), { ok: false, reason: "no-item" }, "the same number in another repo is not this unit");
  assert.deepEqual([...(await leaseRowsOf("app", 421)), ...(await leaseRowsOf("app", 422)), ...(await leaseRowsOf("app", 423)), ...(await leaseRowsOf("app", 424))], [], "nothing was written");
});

test("admission: a claim of an open PR stores the item's kind and head as the lease's identity; an issue stores no head", async () => {
  const t = await tokenOf();
  await seedItem("app", 430, { kind: "pr", head: oid("c0ffee") });
  const pr = await claimUnit(db, who(t), unitOf("app", 430), "fix-draft");
  assert.ok(pr.ok);
  if (!pr.ok) return;
  assert.equal(pr.head, oid("c0ffee"));
  const row = (await leaseRowsOf("app", 430))[0]!;
  assert.equal(row.kind, "pr");
  assert.equal(row.head_oid, oid("c0ffee"));

  await seedItem("app", 431);
  const issue = await claimUnit(db, who(await tokenOf()), unitOf("app", 431), "explore");
  assert.ok(issue.ok);
  if (!issue.ok) return;
  assert.equal(issue.head, null);
  assert.equal((await leaseRowsOf("app", 431))[0]!.head_oid, null);
});

test("admission: two valid claims of different units at once both take, each with its own lease", async () => {
  const [a, b] = [await tokenOf(), await tokenOf()];
  await seedItem("app", 440, { kind: "pr", head: oid("440") });
  await seedItem("app", 441, { kind: "pr", head: oid("441") });
  const [x, y] = await Promise.all([
    claimUnit(db, who(a), unitOf("app", 440), "explore", Date.now, { writable: true, snap: await snapshotUnit(db, a.login, unitOf("app", 440)) }),
    claimUnit(db, who(b), unitOf("app", 441), "explore", Date.now, { writable: true, snap: await snapshotUnit(db, b.login, unitOf("app", 441)) }),
  ]);
  assert.equal(x.ok, true);
  assert.equal(y.ok, true);
  assert.equal((await leaseRowsOf("app", 440))[0]!.head_oid, oid("440"));
  assert.equal((await leaseRowsOf("app", 441))[0]!.head_oid, oid("441"));
});

test("status: a holder sees only the repos it may see; a lease or a lane on another repo is left out", async () => {
  const t = await tokenOf();
  await seedItem("app", 450);
  const claim = await claimUnit(db, who(t), unitOf("app", 450), "explore");
  assert.ok(claim.ok);

  const mine = await statusOf(db, who(t), new Set(["app"]));
  assert.equal(mine.mine.length, 1, "the lease on the visible repo is shown");
  assert.ok(mine.lanes.includes("app"), "the visible opted-in repo is listed");
  assert.equal(mine.lanes.length, 1, "the other opted-in repos are not");

  const other = await statusOf(db, who(t), new Set(["expire"]));
  assert.deepEqual(other.mine, [], "a lease on a repo outside the view is not shown");
  assert.deepEqual(other.lanes, ["expire"], "only the visible repo's lane is listed");

  const none = await statusOf(db, who(t), new Set());
  assert.deepEqual([none.mine, none.lanes, none.countsLastDay], [[], [], []], "a holder with no visible repo sees none");
});

test("a demoted holder's submit, sent without a heartbeat first, is refused as ended, stores nothing, and revokes the lease", async () => {
  const t = await tokenOf();
  await seedItem("app", 460);
  const unit = unitOf("app", 460);
  const claim = await claimUnit(db, who(t), unit, "explore");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  await setRole(db, "cli", t.login, "viewer");
  const before = await countOf("worker_submissions");
  assert.deepEqual(await submit(db, who(t), claim.lease, claim.secret, { summary: "direct", patch: null }), { ok: false, reason: "ended" });
  assert.equal(await countOf("worker_submissions"), before, "nothing was stored");
  assert.equal((await leaseRow(claim.lease))!.state, "revoked", "the lease is revoked at the submit");
  assert.equal((await claimUnit(db, who(await tokenOf()), unit, "explore")).ok, true, "the unit is free for a new claim");
});

test("the worker message limit: the largest valid worker_submit is accepted at the exact limit, and one byte more is refused with nothing written", async () => {
  const t = await tokenOf();
  await seedItem("app", 470, { kind: "pr", head: oid("d470") });
  const claim = await claimUnit(db, who(t), unitOf("app", 470), "fix-draft");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  // Every text at its maximum and every character escaped to six bytes: a patch of exactly PATCH_MAX_BYTES of control characters.
  const headerLines = "diff --git a/notes.txt b/notes.txt\nnew file mode 100644\n--- /dev/null\n+++ b/notes.txt\n@@ -0,0 +1,1 @@\n+";
  const patch = headerLines + "\u0001".repeat(PATCH_MAX_BYTES - Buffer.byteLength(headerLines) - 1) + "\n";
  assert.equal(Buffer.byteLength(patch), PATCH_MAX_BYTES);
  const message = JSON.stringify({
    jsonrpc: "2.0", id: "\u0001".repeat(256), method: "tools/call",
    params: { name: "worker_submit", arguments: { lease: claim.lease, secret: claim.secret, summary: "\u0001".repeat(500), patch } },
  });
  assert.ok(Buffer.byteLength(message) <= WORK_BODY_LIMIT, "the largest valid message fits the limit");
  const atLimit = message + " ".repeat(WORK_BODY_LIMIT - Buffer.byteLength(message));
  assert.equal(Buffer.byteLength(atLimit), WORK_BODY_LIMIT);

  const before = await countOf("worker_submissions");
  const over = await postRaw(t.token, atLimit + " ");
  assert.equal(over.status, 413, "one byte over the limit is refused");
  assert.equal(await countOf("worker_submissions"), before, "nothing was stored");
  assert.equal((await leaseRow(claim.lease))!.state, "active", "the lease is untouched by the refused body");

  const exact = await postRaw(t.token, atLimit);
  assert.equal(exact.status, 200, "the body at the limit is read");
  assert.equal(exact.body.result?.isError, undefined, JSON.stringify(exact.body));
  assert.equal(await countOf("worker_submissions"), before + 1, "the submission is stored");
});

test("a lowering an operator made before the claim refuses it over HTTP, though the stored grant still says write; clearing it lets the claim through", async () => {
  const t = await tokenOf();
  await seedItem("app", 480);
  await setRepoLimit(db, "op", { login: t.login, repo: "app", level: "read" });
  const refused = await call(t.token, "worker_claim", { repo: REPO, number: 480, purpose: "explore" });
  assert.equal(refused.isError, true, "a lowered login takes no claim");
  assert.match(textOf(refused), /no write access/);
  assert.deepEqual(await leaseRowsOf("app", 480), [], "nothing was written");

  await clearRepoLimit(db, "op", t.login, "app");
  assert.equal((await call(t.token, "worker_claim", { repo: REPO, number: 480, purpose: "explore" })).isError, undefined, "the claim is taken once the lowering is cleared");
});

test("the current role decides: an operator demoted to maintainer takes work once GitHub confirms its write again; a claim admitted as operator is refused once only the role changed; a viewer is refused", async () => {
  const op = await tokenOf({ role: "operator" });
  await seedItem("app", 481);
  await seedItem("app", 482);
  await seedItem("app", 483);
  assert.equal((await call(op.token, "worker_claim", { repo: REPO, number: 481, purpose: "explore" })).isError, undefined, "an operator takes work");
  // A role change deletes the login's cached permissions (setRole), so the demoted credential holds again only once GitHub confirms
  // its write: grantWrite stands for that confirmation here.
  await setRole(db, "cli", op.login, "maintainer");
  await grantWrite(db, op.login, CLAIMED_REPOS);
  const maintained = await call(op.token, "worker_claim", { repo: REPO, number: 482, purpose: "explore" });
  assert.equal(maintained.isError, undefined, `a maintainer takes work: ${textOf(maintained)}`);

  // Only the role changes between the snapshot and the write (set directly, so the grant is the same): admission is refused.
  await db.run(db.k.updateTable("access").set({ role: "operator" }).where("login", "=", op.login));
  const snap = await snapshotUnit(db, op.login, unitOf("app", 483));
  await db.run(db.k.updateTable("access").set({ role: "maintainer" }).where("login", "=", op.login));
  assert.deepEqual(await claimUnit(db, who(op), unitOf("app", 483), "explore", Date.now, { writable: true, snap }), { ok: false, reason: "permission-changed" }, "admission bound to the operator role is not the maintainer's");
  assert.deepEqual(await leaseRowsOf("app", 483), [], "nothing was written");

  await setRole(db, "cli", op.login, "viewer");
  const viewer = await post(op.token, "tools/call", { name: "worker_claim", arguments: { repo: REPO, number: 484, purpose: "explore" } });
  assert.ok(viewer.status === 401 || viewer.body.result?.isError === true, "a viewer takes no unit");
});

test("an expired permission is refused over HTTP: a write GitHub confirmed long ago takes no claim, and nothing is written", async () => {
  const t = await tokenOf();
  await seedItem("app", 485);
  await setChecked(t.login, "app", "2000-01-01T00:00:00.000Z");
  const r = await call(t.token, "worker_claim", { repo: REPO, number: 485, purpose: "explore" });
  assert.equal(r.isError, true, "the expired grant takes no claim");
  assert.match(textOf(r), /no write access/);
  assert.deepEqual(await leaseRowsOf("app", 485), [], "nothing was written");
});

test("without a live check, a stored write counts only while GitHub confirmed it within the read window", async () => {
  const t = await tokenOf();
  await seedItem("app", 486);
  await setChecked(t.login, "app", "2000-01-01T00:00:00.000Z");
  assert.deepEqual(await claimUnit(db, who(t), unitOf("app", 486), "explore"), { ok: false, reason: "no-write" }, "an old confirmation is not taken");
  await savePermissions(db, [{ login: t.login, repo: "app", permission: "write", checkedAt: new Date().toISOString() }]);
  assert.equal((await claimUnit(db, who(t), unitOf("app", 486), "explore")).ok, true, "a fresh confirmation is taken");
});

test("a PR with no valid head commit is not claimed: nothing is written, and no lease ever holds a null or malformed head", async () => {
  const t = await tokenOf();
  await seedItem("app", 490, { kind: "pr", head: null });
  await seedItem("app", 491, { kind: "pr", head: "not-a-commit" });
  assert.deepEqual(await claimUnit(db, who(t), unitOf("app", 490), "fix-draft"), { ok: false, reason: "no-head" });
  assert.deepEqual(await claimUnit(db, who(t), unitOf("app", 491), "fix-draft"), { ok: false, reason: "no-head" });
  assert.deepEqual([...(await leaseRowsOf("app", 490)), ...(await leaseRowsOf("app", 491))], [], "no lease was written");
  const r = await call(t.token, "worker_claim", { repo: REPO, number: 490, purpose: "fix-draft" });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /no valid head commit/);
});

test("a PR whose head moved: the holder's heartbeat is refused and ends the lease, the status shows the bound head, and the unit is claimed again at the new head", async () => {
  const t = await tokenOf();
  const next = await tokenOf();
  await seedItem("app", 492, { kind: "pr", head: oid("a1") });
  const claim = await call(t.token, "worker_claim", { repo: REPO, number: 492, purpose: "fix-draft" });
  const lease = leaseId(textOf(claim));
  const secret = field(textOf(claim), "secret");
  const status = JSON.parse(/\{[\s\S]*\}/.exec(textOf(await call(t.token, "worker_status", {})))![0]!);
  assert.equal(status.mine[0].head, oid("a1"), "status shows the head the lease is bound to");
  await setHead(492, oid("a2"));

  const late = await call(t.token, "worker_heartbeat", { lease, secret, progress: "still on a1" });
  assert.equal(late.isError, true, "the old head's holder is refused");
  assert.match(textOf(late), /head \(or kind\) moved/);
  assert.equal((await leaseRow(lease))!.state, "revoked", "the lease ends at the holder's call");
  assert.equal((await leaseRow(lease))!.progress, null, "the old head's progress line is not written");

  const taken = await call(next.token, "worker_claim", { repo: REPO, number: 492, purpose: "fix-draft" });
  assert.equal(taken.isError, undefined, textOf(taken));
  assert.match(textOf(taken), new RegExp(`head ${oid("a2")}`), "the new claim binds the new head");
  assert.ok(leaseId(textOf(taken)) > lease, "under a larger fencing token");
});

test("an old-head result is stored apart as stale-head and ends the lease; the unit is then claimed at the new head", async () => {
  const old = await tokenOf();
  const next = await tokenOf();
  await seedItem("app", 493, { kind: "pr", head: oid("b1") });
  const first = await call(old.token, "worker_claim", { repo: REPO, number: 493, purpose: "fix-draft" });
  const lease = leaseId(textOf(first));
  const secret = field(textOf(first), "secret");
  await setHead(493, oid("b2"));

  const sub = await call(old.token, "worker_submit", { lease, secret, summary: "fixed it on the old head", patch: "" });
  assert.equal(sub.isError, undefined, textOf(sub));
  assert.match(textOf(sub), /old head/, "the reply says the result is for an old head");
  assert.match(textOf(sub), /kept apart/);
  const rows = await db.all(db.k.selectFrom("worker_submissions").select(["lease_id", "state"]).where("lease_id", "=", lease));
  assert.deepEqual(rows.map((r) => r.state), ["stale-head"], "the old-head result is stored apart from current ones");
  assert.equal((await leaseRow(lease))!.state, "submitted");

  const fresh = await call(next.token, "worker_claim", { repo: REPO, number: 493, purpose: "fix-draft" });
  assert.equal(fresh.isError, undefined, textOf(fresh));
  assert.match(textOf(fresh), new RegExp(`head ${oid("b2")}`), "the new claim binds the new head");
  assert.ok(leaseId(textOf(fresh)) > lease, "under a larger fencing token");
});

test("a result for the head the PR still has is stored as current, not stale", async () => {
  const t = await tokenOf();
  await seedItem("app", 494, { kind: "pr", head: oid("c1") });
  const claim = await claimUnit(db, who(t), unitOf("app", 494), "fix-draft");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  const sub = await submit(db, who(t), claim.lease, claim.secret, { summary: "on c1", patch: null });
  assert.ok(sub.ok);
  if (!sub.ok) return;
  assert.equal(sub.stale, false);
  assert.equal((await db.get(db.k.selectFrom("worker_submissions").select("state").where("id", "=", sub.submission)))?.state, "stored");
});

test("a claim takes over a PR lease whose head moved, without waiting for its expiry; the old holder is refused and nothing is stored for it", async () => {
  const old = await tokenOf();
  const next = await tokenOf();
  await seedItem("app", 495, { kind: "pr", head: oid("d1") });
  const first = await claimUnit(db, who(old), unitOf("app", 495), "fix-draft");
  assert.ok(first.ok);
  if (!first.ok) return;
  await setHead(495, oid("d2"));

  const taken = await claimUnit(db, who(next), unitOf("app", 495), "fix-draft");
  assert.equal(taken.ok, true, "the unit is taken at the new head while the old lease is within its expiry");
  if (!taken.ok) return;
  assert.equal(taken.requeued, true, "the old lease is taken over");
  assert.equal(taken.head, oid("d2"));
  assert.ok(taken.lease > first.lease, "under a larger fencing token");
  assert.equal((await leaseRow(first.lease))!.state, "revoked");
  assert.deepEqual(await heartbeat(db, who(old), first.lease, first.secret, null), { ok: false, reason: "ended" }, "the old holder is refused");
  assert.deepEqual(await submit(db, who(old), first.lease, first.secret, { summary: "old head", patch: null }), { ok: false, reason: "ended" }, "its old-head result is not stored");
});

test("the gate reads the role from the claim's snapshot: a login demoted after its caller's role was read is refused before anything is written", async () => {
  const t = await tokenOf();
  await seedItem("app", 510);
  // The user as the request read it before the demotion (a maintainer with write); the demotion lands before the claim's snapshot.
  const stale = { login: t.login, role: "maintainer", canWrite: async () => true, canRead: async () => true, permissionError: async () => null } as unknown as User;
  await setRole(db, "cli", t.login, "viewer");
  const env = { db, work: true, token: { id: t.id, expiresAt: t.expiresAt }, user: async () => stale } as unknown as McpEnv;
  await assert.rejects(workerTool(env, "worker_claim", { repo: REPO, number: 510, purpose: "explore" }),
    (e: unknown) => e instanceof HttpError && e.status === 403 && /only operators and maintainers take work/.test(e.message), "the snapshot's role refuses the claim");
  assert.deepEqual(await leaseRowsOf("app", 510), [], "nothing was written");
});

test("an operator takes work by its role alone, with no stored write grant; a maintainer without one is refused over HTTP", async () => {
  const op = await tokenOf({ role: "operator", write: false });
  const mt = await tokenOf({ role: "maintainer", write: false });
  await seedItem("app", 511);
  await seedItem("app", 512);
  assert.equal((await call(op.token, "worker_claim", { repo: REPO, number: 511, purpose: "explore" })).isError, undefined, "the operator takes the claim");
  const refused = await call(mt.token, "worker_claim", { repo: REPO, number: 512, purpose: "explore" });
  assert.equal(refused.isError, true, "the maintainer without a grant takes nothing");
  assert.match(textOf(refused), /no write access/);
  assert.deepEqual(await leaseRowsOf("app", 512), [], "nothing was written");
});

test("the commit reads a maintainer's confirmation at the write's own clock: a live admission whose grant went stale before the write takes nothing", async () => {
  const t = await tokenOf();
  await seedItem("app", 513);
  const unit = unitOf("app", 513);
  const snap = await snapshotUnit(db, t.login, unit);
  await setChecked(t.login, "app", "2000-01-01T00:00:00.000Z");
  assert.deepEqual(await claimUnit(db, who(t), unit, "explore", Date.now, { writable: true, snap }), { ok: false, reason: "permission-expired" });
  assert.deepEqual(await leaseRowsOf("app", 513), [], "nothing was written");
});

test("a grant's freshness is read at the write's own clock, not when the claim began: a claim begun while the grant was fresh takes nothing once it has gone stale", async () => {
  const t = await tokenOf();
  await seedItem("app", 514);
  const confirmed = Date.now() - PERM_READ_TTL - 1_000; // GitHub confirmed the grant just past the read window, by now
  await setChecked(t.login, "app", new Date(confirmed).toISOString());
  const began = confirmed + 1_000; // the claim began inside the window
  assert.deepEqual(await claimUnit(db, who(t), unitOf("app", 514), "explore", ticks(began, Date.now())), { ok: false, reason: "permission-expired" });
  assert.deepEqual(await leaseRowsOf("app", 514), [], "nothing was written");
});

test("a PR's head must be a git object id of exactly 40 or 64 digits: 39, 41 and 63 take no claim, while 40 and 64 are claimed", async () => {
  const t = await tokenOf();
  const cases: [number, string, boolean][] = [[515, "1".repeat(39), false], [516, "1".repeat(41), false], [517, "1".repeat(63), false], [518, "1".repeat(40), true], [519, "1".repeat(64), true]];
  for (const [number, head, ok] of cases) {
    await seedItem("app", number, { kind: "pr", head });
    const r = await claimUnit(db, who(t), unitOf("app", number), "fix-draft");
    assert.equal(r.ok, ok, `a head of ${head.length} digits`);
    if (!r.ok) assert.deepEqual(r, { ok: false, reason: "no-head" });
  }
});

test("a closed PR keeps its head and kind, but its lease holds nothing: the heartbeat is refused and ends it, and a submit is stored as stale, not current", async () => {
  const t = await tokenOf();
  await seedItem("app", 520, { kind: "pr", head: oid("520") });
  await seedItem("app", 521, { kind: "pr", head: oid("521") });
  const held = await claimUnit(db, who(t), unitOf("app", 520), "fix-draft");
  const sent = await claimUnit(db, who(t), unitOf("app", 521), "fix-draft");
  assert.ok(held.ok && sent.ok);
  if (!held.ok || !sent.ok) return;
  await db.run(db.k.updateTable("items").set({ state: "CLOSED" }).where("repo", "=", "app").where("number", "in", [520, 521]));

  assert.deepEqual(await heartbeat(db, who(t), held.lease, held.secret, "still going"), { ok: false, reason: "lost" }, "a closed item's lease holds nothing");
  assert.equal((await leaseRow(held.lease))!.state, "revoked");
  const sub = await submit(db, who(t), sent.lease, sent.secret, { summary: "after the close", patch: null });
  assert.ok(sub.ok);
  if (!sub.ok) return;
  assert.equal(sub.lost, "item closed");
  assert.equal(sub.stale, true);
  assert.equal((await db.get(db.k.selectFrom("worker_submissions").select("state").where("id", "=", sub.submission)))?.state, "stale-head");
});

test("a lease whose repo stopped being tracked holds nothing: its submit is stored as stale, not current", async () => {
  await trackRepo(db, "lapsed");
  await writeSetting(db, laneKey("lapsed"), "on");
  await seedItem("lapsed", 1);
  const t = await tokenOf();
  await grantWrite(db, t.login, ["lapsed"]);
  const claim = await claimUnit(db, who(t), unitOf("lapsed", 1), "explore");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  assert.equal(await removeTrackedRepo(db, "lapsed", "cli"), true);
  const sub = await submit(db, who(t), claim.lease, claim.secret, { summary: "after the repo left tracking", patch: null });
  assert.ok(sub.ok);
  if (!sub.ok) return;
  assert.equal(sub.lost, "repo untracked");
  assert.equal((await db.get(db.k.selectFrom("worker_submissions").select("state").where("id", "=", sub.submission)))?.state, "stale-head");
});

test("a lease whose holder's write access was withdrawn holds nothing: its heartbeat is refused and ends it, and its submit is stored as stale", async () => {
  const t = await tokenOf();
  await seedItem("app", 522, { kind: "pr", head: oid("522") });
  await seedItem("app", 523, { kind: "pr", head: oid("523") });
  const a = await claimUnit(db, who(t), unitOf("app", 522), "fix-draft");
  const b = await claimUnit(db, who(t), unitOf("app", 523), "fix-draft");
  assert.ok(a.ok && b.ok);
  if (!a.ok || !b.ok) return;
  await savePermissions(db, [{ login: t.login, repo: "app", permission: "read", checkedAt: "2999-01-01T00:00:00.000Z" }]);

  assert.deepEqual(await heartbeat(db, who(t), a.lease, a.secret, null), { ok: false, reason: "lost" }, "the withdrawn holder's lease ends at its call");
  assert.equal((await leaseRow(a.lease))!.state, "revoked");
  const sub = await submit(db, who(t), b.lease, b.secret, { summary: "after the grant went", patch: null });
  assert.ok(sub.ok);
  if (!sub.ok) return;
  assert.equal(sub.lost, "permission withdrawn");
  assert.equal((await db.get(db.k.selectFrom("worker_submissions").select("state").where("id", "=", sub.submission)))?.state, "stale-head");
});

test("a lease from before the identity columns (kind NULL) holds nothing: its heartbeat is refused, its submit is stored as stale, and a claim takes its unit over", async () => {
  const t = await tokenOf();
  for (const n of [524, 525, 526]) await seedItem("app", n);
  // A lease as it was stored before the identity columns: no kind, no head.
  const legacy = async (number: number): Promise<{ id: number; secret: string }> => {
    const secret = `wkl_legacy_${number}`;
    const now = new Date().toISOString();
    await db.run(db.k.insertInto("worker_leases").values({ repo: "app", number, token_id: t.id, login: t.login, purpose: "explore", secret_hash: sha256hex(secret), state: "active", claimed_at: now, heartbeat_at: now, expires_at: new Date(Date.now() + HOUR).toISOString(), kind: null, head_oid: null }));
    const row = await db.get(db.k.selectFrom("worker_leases").select("id").where("repo", "=", "app").where("number", "=", number).orderBy("id", "desc"));
    return { id: Number(row!.id), secret };
  };
  const a = await legacy(524);
  const b = await legacy(525);
  assert.deepEqual(await heartbeat(db, who(t), a.id, a.secret, null), { ok: false, reason: "lost" }, "the legacy lease holds nothing");
  assert.equal((await leaseRow(a.id))!.state, "revoked");
  const sub = await submit(db, who(t), b.id, b.secret, { summary: "a legacy result", patch: null });
  assert.ok(sub.ok);
  if (!sub.ok) return;
  assert.equal(sub.lost, "no identity");
  assert.equal((await db.get(db.k.selectFrom("worker_submissions").select("state").where("id", "=", sub.submission)))?.state, "stale-head");

  await legacy(526);
  const taken = await claimUnit(db, who(await tokenOf()), unitOf("app", 526), "explore");
  assert.equal(taken.ok, true, "the unit is free for a claim");
  if (!taken.ok) return;
  assert.equal(taken.requeued, true, "the legacy lease is taken over, not held");
});

test("a maintainer's grant GitHub confirmed long ago holds no lease, though the stored grant still says write: heartbeats cannot renew it, and a submit is stored as stale", async () => {
  const t = await tokenOf();
  await seedItem("app", 530, { kind: "pr", head: oid("530") });
  await seedItem("app", 531, { kind: "pr", head: oid("531") });
  const a = await claimUnit(db, who(t), unitOf("app", 530), "fix-draft");
  const b = await claimUnit(db, who(t), unitOf("app", 531), "fix-draft");
  assert.ok(a.ok && b.ok);
  if (!a.ok || !b.ok) return;
  // Time passes with no new GitHub check: the confirmation is past the read window when the holder calls.
  await setChecked(t.login, "app", new Date(Date.now() - PERM_READ_TTL - 1_000).toISOString());

  assert.deepEqual(await heartbeat(db, who(t), a.lease, a.secret, "still going"), { ok: false, reason: "lost" }, "a stale confirmation ends the lease at the call");
  assert.equal((await leaseRow(a.lease))!.state, "revoked");
  assert.equal((await leaseRow(a.lease))!.end_reason, "permission expired");
  assert.deepEqual(await heartbeat(db, who(t), a.lease, a.secret, "again"), { ok: false, reason: "ended" }, "the next heartbeat finds it ended, not renewed");
  const sub = await submit(db, who(t), b.lease, b.secret, { summary: "after the confirmation aged out", patch: null });
  assert.ok(sub.ok);
  if (!sub.ok) return;
  assert.equal(sub.lost, "permission expired");
  assert.equal(sub.stale, true);
  assert.equal((await db.get(db.k.selectFrom("worker_submissions").select("state").where("id", "=", sub.submission)))?.state, "stale-head");
});

test("a claim takes over a maintainer's lease whose confirmation went stale, without waiting for its expiry; the old holder is refused after", async () => {
  const t = await tokenOf();
  await seedItem("app", 532);
  const unit = unitOf("app", 532);
  const claim = await claimUnit(db, who(t), unit, "explore");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  await setChecked(t.login, "app", new Date(Date.now() - PERM_READ_TTL - 1_000).toISOString());

  const next = await claimUnit(db, who(await tokenOf()), unit, "explore");
  assert.equal(next.ok, true, "the unit is taken over at once, while the old lease is still within its expiry");
  if (!next.ok) return;
  assert.equal(next.requeued, true);
  assert.ok(next.lease > claim.lease, "under a larger fencing token");
  assert.equal((await leaseRow(claim.lease))!.end_reason, "permission expired");
  assert.deepEqual(await heartbeat(db, who(t), claim.lease, claim.secret, null), { ok: false, reason: "ended" }, "the old holder is refused after the takeover");
});

test("a credential's expiry is read at the write's own clock: a claim, heartbeat or submit begun before the expiry is refused once it has passed", async () => {
  const o = await tokenOf({ role: "operator" });
  await seedItem("app", 533, { kind: "pr", head: oid("533") });
  await seedItem("app", 534, { kind: "pr", head: oid("534") });
  await seedItem("app", 535);
  const a = await claimUnit(db, who(o), unitOf("app", 533), "fix-draft");
  const b = await claimUnit(db, who(o), unitOf("app", 534), "fix-draft");
  assert.ok(a.ok && b.ok);
  if (!a.ok || !b.ok) return;
  // The credential expired a second ago; the calls below began a minute ago, while it was still valid.
  await db.run(db.k.updateTable("mcp_tokens").set({ expires_at: new Date(Date.now() - 1_000).toISOString() }).where("id", "=", o.id));
  const began = Date.now() - 60_000;

  assert.deepEqual(await claimUnit(db, who(o), unitOf("app", 535), "explore", ticks(began, Date.now())), { ok: false, reason: "ineligible" }, "a claim is refused at the write's clock");
  assert.deepEqual(await heartbeat(db, who(o), a.lease, a.secret, null, ticks(began, Date.now())), { ok: false, reason: "ended" }, "a heartbeat is refused at the write's clock");
  assert.equal((await leaseRow(a.lease))!.state, "revoked");
  assert.deepEqual(await submit(db, who(o), b.lease, b.secret, { summary: "late", patch: null }, ticks(began, Date.now())), { ok: false, reason: "ended" }, "a submit is refused at the write's clock");
  assert.equal((await leaseRow(b.lease))!.state, "revoked");
  assert.equal((await db.all(db.k.selectFrom("worker_submissions").select("id").where("lease_id", "=", b.lease))).length, 0, "no submission was stored");
});

// The begin and commit boundary: a call reads the clock when it begins and again inside its write. The lease is judged at the
// write's own reading, so a call that began while its lease was live and commits after the expiry writes nothing.
test("a heartbeat begun before its lease expired, and committed after, writes nothing: the progress line, the expiry and the audit stay as they were", async () => {
  const t = await tokenOf();
  const unit = unitOf("expire", 30);
  const t0 = Date.now() + HOUR;
  const claim = await claimUnit(db, who(t), unit, "explore", fixed(t0));
  assert.ok(claim.ok);
  if (!claim.ok) return;
  const before = await leaseRow(claim.lease);
  const auditBefore = (await auditOf(unitName(unit))).length;
  const expiry = t0 + WORK_LEASE_MS;
  assert.deepEqual(await heartbeat(db, who(t), claim.lease, claim.secret, "late line", ticks(expiry - 1, expiry + 1)), { ok: false, reason: "expired" });
  assert.deepEqual(await leaseRow(claim.lease), before, "the expired lease keeps its progress line and expiry");
  assert.equal((await auditOf(unitName(unit))).length, auditBefore, "no audit entry for the refused heartbeat");
});

test("a release begun before its lease expired, and committed after, ends nothing: the lease stays as it was and is not released", async () => {
  const t = await tokenOf();
  const unit = unitOf("expire", 32);
  const t0 = Date.now() + HOUR;
  const claim = await claimUnit(db, who(t), unit, "explore", fixed(t0));
  assert.ok(claim.ok);
  if (!claim.ok) return;
  const before = await leaseRow(claim.lease);
  const expiry = t0 + WORK_LEASE_MS;
  assert.deepEqual(await release(db, who(t), claim.lease, claim.secret, "done", ticks(expiry - 1, expiry + 1)), { ok: false, reason: "expired" });
  assert.deepEqual(await leaseRow(claim.lease), before, "the expired lease is not marked released");
  assert.equal((await auditOf(unitName(unit))).filter((a) => a.action === "worker-release").length, 0, "no release audit entry");
});

test("a submit begun before its lease expired, and committed after, stores nothing: no submission, and the lease is not ended", async () => {
  const t = await tokenOf();
  const unit = unitOf("expire", 33);
  const t0 = Date.now() + HOUR;
  const claim = await claimUnit(db, who(t), unit, "fix-draft", fixed(t0));
  assert.ok(claim.ok);
  if (!claim.ok) return;
  const before = await leaseRow(claim.lease);
  const stored = await countOf("worker_submissions");
  const expiry = t0 + WORK_LEASE_MS;
  assert.deepEqual(await submit(db, who(t), claim.lease, claim.secret, { summary: "late result", patch: null }, ticks(expiry - 1, expiry + 1)), { ok: false, reason: "expired" });
  assert.equal(await countOf("worker_submissions"), stored, "no submission was stored");
  assert.deepEqual(await leaseRow(claim.lease), before, "the expired lease is not ended by the submit");
});

test("a claim begun while the holder's lease was live takes the unit over when it commits after that lease expired; the new expiry runs from the commit", async () => {
  const old = await tokenOf();
  const next = await tokenOf();
  const unit = unitOf("expire", 34);
  const t0 = Date.now() + HOUR;
  const first = await claimUnit(db, who(old), unit, "explore", fixed(t0));
  assert.ok(first.ok);
  if (!first.ok) return;
  const expiry = t0 + WORK_LEASE_MS;
  const began = expiry - 1;
  const committed = expiry + 5_000;
  const taken = await claimUnit(db, who(next), unit, "explore", ticks(began, committed));
  assert.ok(taken.ok, "the claim is not held by the lease that expired before its commit");
  if (!taken.ok) return;
  assert.equal(taken.requeued, true, "the expired lease was taken over");
  assert.equal((await leaseRow(first.lease))!.state, "expired", "the old lease ends as expired");
  assert.ok(Date.parse(taken.expiresAt) > committed, "the new lease runs past the commit clock");
  assert.ok(Date.parse(taken.expiresAt) > began + WORK_LEASE_MS, "its expiry is set at the commit, later than the begin clock would give");
});

test("a heartbeat begun and committed while its lease is live extends it from the commit clock, not from when the call began", async () => {
  const t = await tokenOf();
  const unit = unitOf("expire", 35);
  const t0 = Date.now() + HOUR;
  const claim = await claimUnit(db, who(t), unit, "explore", fixed(t0));
  assert.ok(claim.ok);
  if (!claim.ok) return;
  const began = t0 + 60_000;
  const committed = t0 + 5 * 60_000;
  const beat = await heartbeat(db, who(t), claim.lease, claim.secret, "still going", ticks(began, committed));
  assert.equal(beat.ok, true);
  if (!beat.ok) return;
  assert.ok(Date.parse(beat.expiresAt) > committed + WORK_LEASE_MS - 1, "the expiry is a lease's length past the commit");
  assert.ok(Date.parse(beat.expiresAt) > began + WORK_LEASE_MS, "later than the begin clock alone would give");
  assert.equal((await leaseRow(claim.lease))!.progress, "still going");
});
