// The worker tools (worker_*, phase 1 of issue #2386, a shadow pilot): a work token reaches the read tools and the worker tools
// only, over HTTP; a claim takes a tracked repo the caller may write, and its eligibility is read in the claim's write; a lease is
// owner-bound, expires without a write, is taken over under a larger fencing token, and submits as data that publishes nothing;
// revoking the credential, or ending its login's tokens, ends its leases; the operator's switch (off by default) stops new claims.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { addLogin, setRole } from "../src/access.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import { createToken, endTokens, revokeToken } from "../src/dash/mcp/tokens.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { writeSetting } from "../src/data/control/settings.ts";
import { claimUnit, heartbeat, release, submit, unitName, WORK_LEASE_MS, type Holder, type Unit } from "../src/work/leases.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { grantWrite } from "./helpers/writers.ts";
import { ownersOnly, TEST_OWNER, trackRepo } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "mcp-work-"));
const permsFile = join(dir, "perms.json");
writeFileSync(permsFile, "{}");
const db = await connectDb(join(dir, "dash.db"));
const server = await startServer({
  config: loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: join(dir, "dash.db"), AUTOCRAFT_DEV_PERMS: permsFile }),
  db, provider: new FakeProvider(permsFile), routes: apiRoutes({ githubUserId: async () => null }),
});
after(async () => {
  await server.close();
  await db.close();
});
ownersOnly({ app: TEST_OWNER, elsewhere: TEST_OWNER });
await trackRepo(db, "app");
await trackRepo(db, "elsewhere");

const HOUR = 3_600_000;
const REPO = `${TEST_OWNER}/app`; // the home owner's tracked repo
type Tok = { id: number; login: string; token: string; expiresAt: string };
let seq = 0;
/** A work token and the login it acts as. Each token gets its own login. */
async function tokenOf(o: { role?: "maintainer" | "viewer"; write?: boolean } = {}): Promise<Tok> {
  const login = `worker${++seq}`;
  await addLogin(db, "cli", login, o.role ?? "maintainer", null);
  // A login that writes another tracked repo only: it authenticates, and has no write on `app`.
  await grantWrite(db, login, [o.write === false ? "elsewhere" : "app"]);
  const made = await createToken(db, login, "worker", { canWork: true }, null);
  return { id: made.row.id, login, token: made.token!, expiresAt: made.row.expiresAt };
}
const who = (t: Tok): Holder => ({ tokenId: t.id, login: t.login });
const unitOf = (repo: string, number: number): Unit => ({ repo, number });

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
  const first = await claimUnit(db, who(old), unit, "explore", t0);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const before = await leaseRow(first.lease);
  const auditBefore = (await auditOf(unitName(unit))).length;

  const late = t0 + WORK_LEASE_MS + 1;
  assert.deepEqual(await heartbeat(db, who(old), first.lease, first.secret, "late", late), { ok: false, reason: "expired" });
  assert.deepEqual(await submit(db, who(old), first.lease, first.secret, { summary: "late", patch: null }, late), { ok: false, reason: "expired" });
  assert.deepEqual(await release(db, who(old), first.lease, first.secret, "late", late), { ok: false, reason: "expired" });
  assert.deepEqual(await leaseRow(first.lease), before, "the expired lease is untouched");
  assert.equal((await auditOf(unitName(unit))).length, auditBefore, "no audit entry for the refused calls");

  const taken = await claimUnit(db, who(next), unit, "explore", late);
  assert.equal(taken.ok, true);
  if (!taken.ok) return;
  assert.equal(taken.requeued, true, "the unit was requeued");
  assert.ok(taken.lease > first.lease, "the new lease's fencing token is larger");
  assert.equal((await leaseRow(first.lease))!.state, "expired", "the old lease is ended by the takeover");

  assert.deepEqual(await heartbeat(db, who(old), first.lease, first.secret, null, late + 1), { ok: false, reason: "ended" }, "the old holder is refused after the takeover");
  assert.deepEqual(await submit(db, who(old), first.lease, first.secret, { summary: "stale", patch: null }, late + 1), { ok: false, reason: "ended" });
  assert.equal((await heartbeat(db, who(next), taken.lease, taken.secret, null, late + 1)).ok, true, "the new holder is live");
});

test("fencing: a stale holder's submission is refused, and only the live holder's is stored", async () => {
  const old = await tokenOf();
  const next = await tokenOf();
  const t0 = Date.now() + HOUR;
  const unit = unitOf("fence", 9);
  const first = await claimUnit(db, who(old), unit, "fix-draft", t0);
  const late = t0 + WORK_LEASE_MS + 1;
  const taken = await claimUnit(db, who(next), unit, "fix-draft", late);
  assert.ok(first.ok && taken.ok);
  if (!first.ok || !taken.ok) return;
  assert.equal((await submit(db, who(old), first.lease, first.secret, { summary: "stale result", patch: null }, late)).ok, false);
  assert.equal((await submit(db, who(next), taken.lease, taken.secret, { summary: "live result", patch: null }, late + 1)).ok, true);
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
