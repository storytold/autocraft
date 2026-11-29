// Text the planner stores once for every reader (queue rows, plan reasons, waits, decision facts) and the Needs feed are cut per
// reader: viewers get no staff text, a quiet pull request no staff discussion, and nobody a name of a repo hidden from them.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { QueuePage } from "../web/src/api/types.ts";
import { after, before, test } from "node:test";
import { addLogin } from "../src/access.ts";
import { finishRun, insertRun } from "../src/agents/runs.ts";
import { scopeToTracked } from "../src/repos.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "visibility-sec3-"));
const dbFile = join(dir, "dash.db");
const permsFile = join(dir, "perms.json");
writeFileSync(permsFile, JSON.stringify({}));
const db = await connectDb(dbFile);
let base = "";
let close: () => Promise<void>;

before(async () => {
  const now = new Date().toISOString();
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "open-app", pipeline: 1 }, { name: "vault", pipeline: 1 }, { name: "oldrepo", pipeline: 1 }]));
  await db.run(db.k.deleteFrom("tracked_repos").where("name", "=", "oldrepo"));
  await putRepos(db, [{ name: "open-app", visibility: "public" }, { name: "vault", visibility: "private" }, { name: "oldrepo", visibility: "private" }]);
  const item = (repo: string, number: number, kind: string, state: string, title: string, body: string, head_oid: string | null, author: string, created_at: string, updated_at: string) =>
    db.run(db.k.insertInto("items").values({ repo, number, kind, state, title, body, head_oid, author, created_at, updated_at }));
  for (const [repo, n, kind] of [["open-app", 1, "pr"], ["open-app", 2, "pr"], ["open-app", 10, "issue"], ["vault", 7, "pr"], ["vault", 9, "pr"], ["oldrepo", 5, "pr"]] as const)
    await item(repo, n, kind, "OPEN", `title ${repo}#${n}`, "body", kind === "pr" ? `h${n}` : null, "alice", now, now);
  // open-app#2 is the quiet pull request of a security finding.
  await db.prepare("INSERT INTO security_scans (id, repo, state, started_by, started_at) VALUES (1, 'open-app', 'done', 'boss', ?)").run(now);
  await db.prepare(`INSERT INTO security_findings (repo, number, scan_id, area, title, severity, urgent, state, refs, reach, impact, fingerprint, created_at, updated_at, fix_pr)
    VALUES ('open-app', 50, 1, 'a', 't', 'high', 0, 'landing', '[]', 'r', 'i', 'fp', ?, ?, 2)`).run(now, now);
  // Queue rows as the planner stores them, with staff text in every field a viewer must not read.
  const plan = db.prepare("INSERT INTO item_plans (repo, number, kind, head, state, actions, wait, reasons, note, view, planned_at) VALUES (?, ?, 'pr', ?, 'needs-decision', '[]', ?, ?, 'MARK-PLAN-NOTE', ?, ?)");
  for (const [repo, n] of [["open-app", 1], ["open-app", 2], ["vault", 9], ["oldrepo", 5]] as const) {
    const wait = repo === "open-app" && n === 1 ? "vault#7, which blocks its review" : null;
    const view = {
      gh: "OPEN", scope: true, next: n === 2 ? "Fix-up MARK-NEXT" : "Merge", status: { phase: "Merge", waiting: wait, next: "Merge", since: now },
      queue: { author: "alice", tier: "not", head: `h${n}`, size: "S", label: "bug", verdict: "take", reason: "MARK-REVIEW-REASON", fixes: 0, ci: "success", mergeable: "MERGEABLE",
        path: null, eligible: false, refusedReason: "MARK-REFUSED", reviewedAt: now, blockedLive: false, noCi: false, runsWaiting: 0, runsBlocked: null,
        verify: { state: "failed", kind: "build", summary: "MARK-VERIFY-SUMMARY", note: "MARK-VERIFY-NOTE" } },
    };
    await plan.run(repo, n, `h${n}`, wait, JSON.stringify(['conflicts with vault#9: "MARK-OWNER-NOTE" (MARK-MODEL-REASON)', "verification failed: MARK-VERIFY-SUMMARY"]), JSON.stringify(view), now);
  }
  for (const n of [1, 2]) await db.prepare("INSERT INTO item_rank (repo, number, score, breakdown, computed_at) VALUES ('open-app', ?, 10, ?, ?)").run(n, JSON.stringify({ level: 1, size: "S" }), now);
  // A job across all repos and a sync whose texts name the hidden repo.
  await db.prepare("INSERT INTO jobs (step, params, requested_by, requested_at, state, started_at, ended_at, summary, error) VALUES ('dupes-compare', '{}', 'pipeline', ?, 'failed', ?, ?, 'compared vault#7', 'vault#7 failed')").run(now, now, now);
  await db.prepare("INSERT INTO sync_runs (started_at, ended_at, mode, items, error) VALUES (?, ?, 'search', 0, 'vault: not found')").run(now, now);
  await db.prepare("INSERT INTO merge_batches (repo, branch, state, base_sha, commit_sha, summary, created_at, updated_at) VALUES ('oldrepo', 'integration-oldrepo-1', 'open', 'b', 'c', 'MARK-OLD-BATCH', ?, ?)").run(now, now);
  // A review of open-app#1 that names an operator's statement made on vault#9; a hold on vault#9 blocked by open-app#10.
  await db.run(db.k.insertInto("owner_statements").values({ id: 1, source_kind: "decision-note", source_id: "x", repo: "vault", number: 9, item_title: "title vault#9", author: "boss", text: "MARK-OWNER-NOTE", at: now }));
  const review = (repo: string, number: number, head_oid: string, verdict: string, conflicts: string | null, blocked_by: string | null) =>
    db.run(db.k.insertInto("opus_reviews").values({ repo, number, head_oid, run_id: "r", at: now, verdict, reason: "ok", sure: 1, mode: "full", conflicts, blocked_by }));
  await review("open-app", 1, "h1", "take", JSON.stringify([{ id: 1, reason: "MARK-MODEL-REASON" }]), null);
  await review("vault", 9, "h9", "hold", null, JSON.stringify(["open-app#10"]));
  // A model call recorded without item rows, about the hidden repo.
  await finishRun(db, await insertRun(db, { jobId: null, step: "dupes.compare-prs.opus", stage: 1, promptId: "p", promptVersion: "1", provider: "claude", model: "m", items: [], prompt: "prompt about vault#7" }), { state: "done", output: "vault" });
  await addLogin(db, "cli", "boss", "operator", null);
  await addLogin(db, "cli", "maint", "maintainer", null);
  await addLogin(db, "cli", "reader", "viewer", null);
  await scopeToTracked(db);
  const config = loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: dbFile, AUTOCRAFT_DEV_PERMS: permsFile });
  const s = await startServer({ config, db, provider: new FakeProvider(permsFile), routes: apiRoutes() });
  base = s.url;
  close = s.close;
});
after(async () => {
  await close();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function signIn(login: string) {
  const jar = new Map<string, string>();
  const send = async (path: string) => {
    const r = await fetch(new URL(path, base), { headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), accept: "application/json" }, redirect: "manual" });
    for (const c of r.headers.getSetCookie()) {
      const [kv] = c.split(";");
      jar.set(kv!.slice(0, kv!.indexOf("=")), kv!.slice(kv!.indexOf("=") + 1));
    }
    return r;
  };
  const start = await send("/auth/signin?return_to=/");
  const auth = await send(`${start.headers.get("location")}&login=${login}`);
  assert.equal((await send(auth.headers.get("location")!)).status, 303);
  return async (path: string): Promise<string> => {
    const r = await send(path);
    assert.equal(r.status, 200, `${login} ${path}`);
    return r.text();
  };
}

test("viewers read no staff text of queue rows or of a quiet pull request's next step, and nobody an untracked repo's batches", async () => {
  const boss = await signIn("boss"), reader = await signIn("reader"), maint = await signIn("maint");
  const merge = "/api/queue/page?tab=merge&repos=all";
  assert.match(await boss(merge), /MARK-REVIEW-REASON/);
  const queue = JSON.parse(await reader(merge)) as { mergeRows: { repo: string; number: number; outsideRule: string[] }[] };
  assert.deepEqual(queue.mergeRows.map((r) => `${r.repo}#${r.number}`).sort(), ["open-app#1", "open-app#2"]);
  assert.doesNotMatch(JSON.stringify(queue), /MARK-/);
  const rulesOf = (n: number) => queue.mergeRows.find((r) => r.number === n)!.outsideRule;
  assert.deepEqual(rulesOf(1), ["conflicts with an owner statement", "verification failed"]);
  assert.deepEqual(rulesOf(2), []);
  for (const get of [reader, maint]) assert.doesNotMatch(await get(merge), /oldrepo/);
  // The quiet pull request keeps its tab (from the stored next step) without the text.
  assert.match(await boss("/api/queue/page?tab=all&repos=all"), /MARK-NEXT/);
  assert.doesNotMatch(await reader("/api/queue/page?tab=all&repos=all"), /MARK-/);
  const fix = JSON.parse(await reader("/api/queue/page?tab=fix&repos=all")) as { rows: { number: number; next: string }[] };
  assert.deepEqual(fix.rows.map((r) => [r.number, r.next]), [[2, ""]]);
});

test("the merge tab shows an inconclusive pass to staff and viewers, its note to staff only, and nothing of it on a quiet pull request", async () => {
  const boss = await signIn("boss"), reader = await signIn("reader"), maint = await signIn("maint");
  const stored = await db.prepare("SELECT number, view FROM item_plans WHERE repo = 'open-app'").all() as { number: number; view: string }[];
  const update = db.prepare("UPDATE item_plans SET view = ? WHERE repo = 'open-app' AND number = ?");
  const setVerify = async (verify: unknown) => {
    for (const r of stored) {
      const view = JSON.parse(r.view) as { queue: Record<string, unknown> };
      await update.run(JSON.stringify({ ...view, queue: { ...view.queue, verify } }), r.number);
    }
  };
  const verifyOf = async (get: typeof boss, n: number, verify: unknown) => {
    await setVerify(verify);
    const page = JSON.parse(await get("/api/queue/page?tab=merge&repos=all")) as QueuePage;
    return page.mergeRows.find((r) => r.repo === "open-app" && r.number === n)?.verify;
  };
  const passed = { state: "passed", kind: "regression", summary: null, note: "MARK-VERIFY-NOTE" };
  try {
    for (const [get, staff] of [[boss, true], [reader, false]] as const) {
      const flagged = await verifyOf(get, 1, { ...passed, inconclusive: true });
      assert.equal(flagged?.inconclusive, true, `staff ${staff}`);
      assert.equal(flagged?.note, staff ? "MARK-VERIFY-NOTE" : null);
      // The stored flag decides, not the note: the same note without the flag is no warning.
      assert.equal((await verifyOf(get, 1, { ...passed, inconclusive: false }))?.inconclusive, false, `staff ${staff}`);
      assert.equal((await verifyOf(get, 1, passed))?.inconclusive, false, "a cached row without a flag gets no warning");
    }
    // A stale verification keeps its stored flag, but is no inconclusive pass.
    assert.equal((await verifyOf(boss, 1, { ...passed, state: "stale", inconclusive: true }))?.inconclusive, false);
    // Staff text naming a repo hidden from the reader is blanked for that reader only.
    const naming = { state: "failed", kind: "build", summary: "the base of vault#7 broke", note: "vault#7 was not built", inconclusive: false };
    const full = await verifyOf(boss, 1, naming);
    assert.match(`${full?.summary} ${full?.note}`, /vault#7.*vault#7/);
    const blanked = await verifyOf(maint, 1, naming);
    assert.equal(blanked?.summary, null);
    assert.equal(blanked?.note, null);
    const caseVariant = await verifyOf(maint, 1, { ...naming, summary: "VaULt#7 failed", note: "VAULT#7 was not built" });
    assert.equal(caseVariant?.summary, null);
    assert.equal(caseVariant?.note, null);
    const clone = await verifyOf(maint, 1, { ...naming, summary: "git clone https://github.com/org/vault.git", note: "git@github.com:org/VAULT.git" });
    assert.equal(clone?.summary, null);
    assert.equal(clone?.note, null);
    const punctuated = await verifyOf(maint, 1, { ...naming, summary: "Failed to clone https://github.com/org/VaULT.git.", note: "The repo vault.git.tools is separate." });
    assert.equal(punctuated?.summary, null);
    assert.equal(punctuated?.note, "The repo vault.git.tools is separate.");
    // open-app#2 is quiet for a viewer: nothing of its verification shows.
    const quiet = await verifyOf(reader, 2, { ...passed, inconclusive: true });
    assert.equal(quiet?.inconclusive, false);
    assert.equal(quiet?.note, null);
  } finally {
    for (const r of stored) await update.run(r.view, r.number);
  }
});

test("a maintainer who cannot see a repo finds its name in no fact, wait, statement conflict or model call", async () => {
  const boss = await signIn("boss"), maint = await signIn("maint");
  assert.match(await boss("/api/agents"), /dupes/);
  assert.match(await boss("/api/pipeline/jobs/1"), /vault#7 failed/);
  for (const path of ["/api/next", "/api/maintain/items", "/api/queue/page?tab=merge&repos=all",
    "/api/items/open-app/1", "/api/items/open-app/1/page", "/api/items/open-app/1/trace", "/api/agents", "/api/pipeline", "/api/pipeline/jobs", "/api/pipeline/jobs/1"])
    assert.doesNotMatch(await maint(path), /vault/, path);
  assert.match(await maint("/api/items/open-app/1/page"), /another item, which blocks its review/);
});
