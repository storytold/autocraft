// The worker tools (worker_*, phase 1 of issue #2386, a shadow pilot): a work token reaches the read tools and the worker tools
// only; a lease is owner-bound, expires without a write, is taken over under a larger fencing token, and submits as data that
// publishes nothing; revoking the credential ends its leases; the operator's switch stops new claims.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import { createToken, revokeToken } from "../src/dash/mcp/tokens.ts";
import { claimUnit, heartbeat, release, submit, WORK_LEASE_MS, type Holder } from "../src/work/leases.ts";
import { writeSetting } from "../src/data/control/settings.ts";
import { addLogin } from "../src/access.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const db = await connectDb(join(mkdtempSync(join(SCRATCH, "mcp-work-")), "t.db"));

const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
/** A work token and the login it acts as. Each token gets its own login: a login holds at most 5 live connector tokens. */
type Tok = { id: number; login: string };
let seq = 0;
async function tokenOf(role: "maintainer" | "viewer" = "maintainer"): Promise<Tok> {
  const login = `user${++seq}`;
  await addLogin(db, "cli", login, role, null);
  return { id: (await createToken(db, login, "worker", { canWork: true }, null)).row.id, login };
}
const who = (t: Tok): Holder => ({ tokenId: t.id, login: t.login });

/** A tools/call's reply as the MCP server gives it. */
type Reply = { result: { isError?: boolean; content: { text: string }[] } };
const env = (t: Tok, o: { role?: "maintainer" | "viewer"; work?: boolean } = {}): McpEnv => {
  const login = t.login;
  const role = o.role ?? "maintainer";
  return {
    db, baseUrl: null, credential: "connector", canAnswer: false, work: o.work ?? true, token: { id: t.id, expiresAt: iso(Date.now() + DAY) },
    expensive: () => 0, commandItems: () => 0,
    user: async () => ({ login, role, canWrite: async (repo: string) => role === "maintainer" && repo === "acme/app", canRead: async () => true }) as never,
  };
};
const call = (e: McpEnv, name: string, args: unknown) => handleMcp(e, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as Promise<Reply>;
const listed = async (e: McpEnv): Promise<string[]> => ((await handleMcp(e, { jsonrpc: "2.0", id: 1, method: "tools/list" }) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name));
const field = (text: string, label: string): string => new RegExp(`${label}: (\\S+)`).exec(text)![1]!;
const leaseId = (text: string): number => Number(/^Lease (\d+) on/.exec(text)![1]);
const leaseRow = async (id: number) => await db.get(db.k.selectFrom("worker_leases").selectAll().where("id", "=", id));
const countOf = async (table: "effects" | "worker_submissions"): Promise<number> => Number((await db.get(db.k.selectFrom(table).select((eb) => eb.fn.countAll().as("n"))))?.n ?? 0);
const auditOf = async (target: string): Promise<{ action: string; details: string | null }[]> => (await db.all(db.k.selectFrom("audit").select(["action", "details"]).where("target", "=", target))) as never;

test("a work token reaches the read tools and the worker tools only; no command, setting, revoke or workspace tool is offered or allowed", async () => {
  const t = await tokenOf();
  const names = await listed(env(t));
  for (const n of ["worker_claim", "worker_submit", "list_repos", "my_items"]) assert.ok(names.includes(n), `${n} is offered`);
  for (const n of ["command", "revoke_token", "create_token", "set_my_settings", "edit_prompt", "workspace_open"]) assert.ok(!names.includes(n), `${n} is not offered`);

  for (const n of ["command", "revoke_token", "set_my_settings", "edit_prompt", "create_token"]) {
    const r = await call(env(t), n, {});
    assert.equal(r.result.isError, true, `${n} is refused`);
    assert.match(r.result.content[0]!.text, /work scope/);
  }
  assert.ok((await listed(env(t))).length > 0, "the token still stands after the refused calls");
  assert.notEqual(await db.get(db.k.selectFrom("mcp_tokens").select("id").where("id", "=", t.id)), undefined);
});

test("a credential without the work scope gets no worker tool, and a work token cannot also send commands", async () => {
  const t = await tokenOf();
  assert.ok(!(await listed(env(t, { work: false }))).some((n) => n.startsWith("worker_")));
  assert.equal((await call(env(t, { work: false }), "worker_claim", { repo: "acme/app", number: 7, purpose: "explore" })).result.isError, true);
  await addLogin(db, "cli", "mia-both", "maintainer", null);
  await assert.rejects(createToken(db, "mia-both", "both", { canWork: true, canAnswer: true }, null), /cannot also send commands/);
  const made = await createToken(db, "mia-both", "worker", { canWork: true }, null);
  assert.ok(Date.parse(made.row.expiresAt) <= Date.now() + 7 * DAY + 60_000, "a work token lasts 7 days at most");
  assert.equal(made.row.canAnswer, false);
  assert.equal(made.row.canWork, true);
});

test("a claim takes the unit; a live lease refuses another claim and another token's calls; the holder's calls work", async () => {
  const a = await tokenOf();
  const b = await tokenOf();
  const claim = await call(env(a), "worker_claim", { repo: "acme/app", number: 7, purpose: "explore" });
  assert.equal(claim.result.isError, undefined);
  const lease = leaseId(claim.result.content[0]!.text);
  const secret = field(claim.result.content[0]!.text, "secret");
  assert.ok(secret.startsWith("wkl_"));

  const second = await call(env(b), "worker_claim", { repo: "acme/app", number: 7, purpose: "test" });
  assert.equal(second.result.isError, true, "a second claim is refused while the first is live");
  assert.match(second.result.content[0]!.text, /held by a live lease/);

  const stolen = await call(env(b), "worker_heartbeat", { lease, secret });
  assert.equal(stolen.result.isError, true, "another token cannot use the lease, even with its secret");
  const wrong = await call(env(a), "worker_heartbeat", { lease, secret: "wkl_nope" });
  assert.equal(wrong.result.isError, true, "a wrong secret is refused");
  const mine = await call(env(a), "worker_heartbeat", { lease, secret, progress: "reading the tree" });
  assert.equal(mine.result.isError, undefined);

  const status = JSON.parse(/\{[\s\S]*\}/.exec((await call(env(a), "worker_status", {})).result.content[0]!.text)![0]!);
  assert.equal(status.mine.length, 1);
  assert.equal(status.mine[0].state, "active");
  assert.equal(status.mine[0].progress, "reading the tree");
  const others = JSON.parse(/\{[\s\S]*\}/.exec((await call(env(b), "worker_status", {})).result.content[0]!.text)![0]!);
  assert.deepEqual(others.mine, [], "a token sees only its own leases");
  assert.ok(!(await auditOf("acme/app#7")).some((a) => a.details?.includes(secret)), "the audit never holds the secret");
});

test("an expired lease writes nothing when its holder calls; the next claim takes the unit over, and the old holder is refused after", async () => {
  const old = await tokenOf();
  const next = await tokenOf();
  const t0 = Date.now() + 10 * DAY;
  const first = await claimUnit(db, who(old), { repo: "acme/expire", number: 3 }, "explore", t0);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const before = await leaseRow(first.lease);
  const auditBefore = (await auditOf("acme/expire#3")).length;

  const late = t0 + WORK_LEASE_MS + 1;
  assert.deepEqual(await heartbeat(db, who(old), first.lease, first.secret, "late", late), { ok: false, reason: "expired" });
  assert.deepEqual(await submit(db, who(old), first.lease, first.secret, { summary: "late", patch: null }, late), { ok: false, reason: "expired" });
  assert.deepEqual(await release(db, who(old), first.lease, first.secret, "late", late), { ok: false, reason: "expired" });
  assert.deepEqual(await leaseRow(first.lease), before, "the expired lease is untouched");
  assert.equal((await auditOf("acme/expire#3")).length, auditBefore, "no audit entry for the refused calls");

  const taken = await claimUnit(db, who(next), { repo: "acme/expire", number: 3 }, "explore", late);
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
  const t0 = Date.now() + 20 * DAY;
  const unit = { repo: "acme/fence", number: 9 };
  const first = await claimUnit(db, who(old), unit, "fix-draft", t0);
  const late = t0 + WORK_LEASE_MS + 1;
  const taken = await claimUnit(db, who(next), unit, "fix-draft", late);
  assert.ok(first.ok && taken.ok);
  if (!first.ok || !taken.ok) return;
  const stale = await submit(db, who(old), first.lease, first.secret, { summary: "stale result", patch: null }, late);
  assert.equal(stale.ok, false);
  const live = await submit(db, who(next), taken.lease, taken.secret, { summary: "live result", patch: null }, late + 1);
  assert.equal(live.ok, true);
  const stored = await db.all(db.k.selectFrom("worker_submissions").select(["lease_id", "summary"]).where("lease_id", "in", [first.lease, taken.lease]));
  assert.deepEqual(stored.map((s) => [Number(s.lease_id), s.summary]), [[taken.lease, "live result"]], "only the live holder's submission is stored");
});

test("shadow: a submission is stored as data and publishes nothing; a patch the tree check refuses is not stored", async () => {
  const t = await tokenOf();
  const claim = await claimUnit(db, who(t), { repo: "acme/shadow", number: 2 }, "reproduce");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  const outbox = await countOf("effects");
  const stored = await countOf("worker_submissions");

  const symlink = "diff --git a/x b/x\nnew file mode 120000\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+../../etc/passwd\n";
  const refused = await call(env(t), "worker_submit", { lease: claim.lease, secret: claim.secret, summary: "link", patch: symlink });
  assert.equal(refused.result.isError, true, "a symlink patch is refused");
  assert.equal(await countOf("worker_submissions"), stored, "a refused patch is not stored");

  const ok = await call(env(t), "worker_submit", { lease: claim.lease, secret: claim.secret, summary: "reproduced it", patch: "" });
  assert.equal(ok.result.isError, undefined);
  assert.match(ok.result.content[0]!.text, /nothing is published/);
  assert.equal(await countOf("worker_submissions"), stored + 1, "the submission is stored");
  assert.equal(await countOf("effects"), outbox, "no GitHub write was queued: the effects outbox did not grow");
  const row = await db.get(db.k.selectFrom("worker_submissions").select("state").orderBy("id", "desc").limit(1));
  assert.equal(row!.state, "stored");
  assert.equal((await leaseRow(claim.lease))!.state, "submitted");
});

test("revoking a credential ends its live leases in the same write, so the unit is free at once", async () => {
  const t = await tokenOf();
  const unit = { repo: "acme/revoke", number: 4 };
  const claim = await claimUnit(db, who(t), unit, "explore");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  assert.equal(await revokeToken(db, t.login, t.id, "connector"), true);
  assert.equal((await leaseRow(claim.lease))!.state, "revoked");
  assert.deepEqual(await heartbeat(db, who(t), claim.lease, claim.secret, null), { ok: false, reason: "ended" }, "a revoked credential's lease is refused");
  const next = await tokenOf();
  const again = await claimUnit(db, who(next), unit, "explore");
  assert.equal(again.ok, true, "the unit is free after the revoke");
});

test("the operator's switch refuses new claims; the live holder still heartbeats and submits", async () => {
  const t = await tokenOf();
  const unit = { repo: "acme/switch", number: 5 };
  const claim = await claimUnit(db, who(t), unit, "test");
  assert.ok(claim.ok);
  if (!claim.ok) return;
  await writeSetting(db, "worker_claims", "off");
  const refused = await claimUnit(db, who(await tokenOf()), { repo: "acme/switch", number: 6 }, "test");
  assert.deepEqual(refused, { ok: false, reason: "off" });
  assert.equal((await heartbeat(db, who(t), claim.lease, claim.secret, null)).ok, true, "a live holder still heartbeats");
  await writeSetting(db, "worker_claims", "on");
  assert.equal((await claimUnit(db, who(t), { repo: "acme/switch", number: 6 }, "test")).ok, true, "claims resume when the switch is on");
});

test("a viewer or a login without write access takes no unit", async () => {
  const t = await tokenOf("viewer");
  const r = await call(env(t, { role: "viewer" }), "worker_claim", { repo: "acme/app", number: 7, purpose: "explore" });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0]!.text, /operators and maintainers/);
  const other = await call(env(await tokenOf()), "worker_claim", { repo: "other/repo", number: 7, purpose: "explore" });
  assert.equal(other.result.isError, true);
  assert.match(other.result.content[0]!.text, /no write access/);
});
