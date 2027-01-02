import { test } from "node:test";
import assert from "node:assert/strict";
import { ciSummary, ownEdges, reachedByOwn, redMainPrs, reviewFacts, workflowsSinceSeen } from "../src/item/facts.ts";
import { next } from "../src/item/next.ts";
import { storedCheck } from "../src/github/pr-checks.ts";
import type { OwnDiffReader } from "../src/task/review/own-diffs.ts";
import { AUTO_RULE, type ItemRow, type PrFacts } from "../src/item/contract.ts";
import type { Task } from "../src/task/contract.ts";

const row = (o: Partial<ItemRow> = {}): ItemRow => ({
  item: { repo: "app", number: 1 }, kind: "pr", state: "waiting", goal: "merge", fullReview: true, started: { login: "mira", at: "2026-11-29T01:00:00Z", via: "github" },
  approved: { login: "mira", at: "2026-11-29T01:00:00Z", via: "github" }, acceptedHead: "a", seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null,
  mergeStarted: null, mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: "2026-11-29T01:00:00Z", ...o,
});
const task = (id: number, o: Partial<Task>): Task => ({
  id, item: { repo: "app", number: 1 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a", state: "done",
  outcome: "replied", result: { summary: "" }, pushedHead: null, tries: 1, infraFailures: 0, notBefore: null, sessionId: null, createdAt: "2026-11-29T02:00:00Z", endedAt: "2026-11-29T02:10:00Z", ...o,
});

test("a head is accepted through our own pushes only: someone else's commit under it breaks the chain", () => {
  const fix = task(2, { kind: "fix", scope: null, pushes: true, outcome: "pushed", headAtStart: "a", pushedHead: "b", trigger: { parts: [1] } });
  const edges = ownEdges([{ from: "b", to: "c" }], [fix]);
  assert.equal(reachedByOwn(edges, "a", "c"), true);
  assert.equal(reachedByOwn(edges, "a", "x"), false);
  assert.equal(reachedByOwn([...edges, { from: "x", to: "d" }], "a", "d"), false);
  // Our fix-up after the approval owes a check, which next() starts before the merge; the full review goes on covering the head through
  // it. The author's push covers nothing.
  const made = [{ n: 1, title: "Null check", source: "review" as const, blocking: true, state: "fixed" as const, fixedAt: "b" }];
  const check1 = { fixTask: 2, fixTasks: [2], checkFrom: "a", parts: [1], finalIfUnread: true };
  const all = [task(1, {}), fix];
  assert.deepEqual(reviewFacts(row({ parts: made }), "b", all, edges).fixCheck, check1);
  // Someone else's push on top of the fix-up leaves the check owed once a delta review accepted it; the check reads on from under the fix.
  const delta = task(4, { scope: "delta", headAtStart: "x", trigger: { from: "b" }, result: { summary: "", accepted: true } });
  assert.deepEqual(reviewFacts(row({ parts: made, acceptedHead: "x" }), "x", [...all, delta], edges).fixCheck, check1);
  // A push taken away planned its parts again, and is on no way back from the head.
  assert.equal(reviewFacts(row({ parts: made.map((p) => ({ ...p, state: "planned" as const })) }), "a", all, edges).fixCheck, undefined);
  const check = task(3, { scope: "fix-check", headAtStart: "b", trigger: { ...check1, finalIfUnread: true } });
  const checked = reviewFacts(row({ parts: made }), "b", [...all, check], edges);
  assert.deepEqual([checked.finalCovered, checked.fixCheck, checked.ownChecked], [true, undefined, true]);
  assert.equal(reviewFacts(row({ parts: made }), "x", [...all, check], edges).finalCovered, false);
});

/** A push task of AutoCraft's, and a fixed part. */
const pushed = (id: number, kind: Task["kind"], from: string, to: string, o: Partial<Task> = {}): Task =>
  task(id, { kind, scope: null, pushes: true, outcome: "pushed", headAtStart: from, pushedHead: to, ...o });
const fixedPart = (n: number, at: string, o: object = {}) => ({ n, title: `Part ${n}`, source: "review" as const, blocking: true, state: "fixed" as const, fixedAt: at, ...o });
const outsideOf = (n: number, taskId: number, o: object = {}) => ({ ...fixedPart(n, ""), source: "outside" as const, taskId, outside: { id: `T${n}`, login: "bot", url: null, at: "2026-11-29T02:00:00Z", text: "x" }, ...o });
const facts = (r: ItemRow, head: string, ts: Task[], quiet = false, redMain = false) => reviewFacts(r, head, ts, ownEdges([], ts), null, quiet, redMain);

test("everything AutoCraft pushed since the full read gets one check, which covers the head until AutoCraft pushes again", () => {
  const full = task(1, {});
  const fix = pushed(2, "fix", "a", "b", { trigger: { parts: [1, 2] } });
  const outside = pushed(3, "fix", "b", "c", { trigger: { parts: [], outsideOnly: true } });
  const ci = pushed(4, "ci-fix", "c", "d");
  // Part 2 is listed again: the fix-up no longer answers for it. Part 8 was settled without a change.
  const r = row({ parts: [fixedPart(1, "b"), { ...fixedPart(2, "b"), state: "listed" }, outsideOf(7, 3, { fixedAt: "c" }), outsideOf(8, 3, { state: "dropped", fixedAt: undefined, droppedWhy: "checked elsewhere" })] });
  const tasks = [full, fix, outside, ci];
  const due = facts(r, "d", tasks);
  assert.deepEqual(due.fixCheck, { fixTask: 4, fixTasks: [2, 3, 4], checkFrom: "a", parts: [1, 7, 8], otherPushes: true, finalIfUnread: true });
  assert.deepEqual([due.preMerge, due.finalCovered, due.ownChecked], [undefined, true, undefined], "no second review, and no second full read");

  const check = task(5, { scope: "fix-check", headAtStart: "d", trigger: due.fixCheck! });
  const done = facts(r, "d", [...tasks, check]);
  assert.deepEqual([done.fixCheck, done.finalCovered, done.ownChecked], [undefined, true, true]);
  // A clean merge of the default branch keeps it; a CI fix and a conflict resolution owe a check of their own, from the checked head.
  const update = pushed(6, "update", "d", "e");
  assert.deepEqual([facts(r, "e", [...tasks, check, update]).fixCheck, facts(r, "e", [...tasks, check, update]).ownChecked], [undefined, true]);
  for (const kind of ["ci-fix", "conflict"] as const) {
    const later = facts(r, "f", [...tasks, check, update, pushed(7, kind, "e", "f")]);
    assert.deepEqual([later.fixCheck?.checkFrom, later.fixCheck?.fixTasks, later.ownChecked], ["d", [7], undefined], kind);
  }
  // A full review after the pushes read them all: their check is no longer due, but for the reason the fix-up gave for part 8.
  const again = facts(r, "d", [...tasks, task(8, { scope: "final", headAtStart: "d" })]);
  assert.deepEqual([again.fixCheck?.parts, again.fixCheck?.checkFrom, again.finalCovered], [[8], "d", true]);
});

test("the check names the outside parts of the fix-ups that changed no file for them, and whether a push other than a fix-up of parts is in its range", () => {
  const normal = pushed(2, "fix", "a", "b", { trigger: { parts: [], outsideOnly: true } });
  const last = pushed(3, "fix", "b", "c", { trigger: { parts: [1], outsideLast: true } });
  const r = row({ parts: [fixedPart(1, "c"), outsideOf(7, 2, { fixedAt: "b" }), outsideOf(8, 3, { fixedAt: "c" })] });
  const due = facts(r, "c", [task(1, {}), normal, last]).fixCheck;
  assert.deepEqual(due, { fixTask: 3, fixTasks: [2, 3], checkFrom: "a", parts: [1, 7, 8], outsideLastParts: [8], finalIfUnread: true });
  const ci = facts(r, "d", [task(1, {}), normal, last, pushed(4, "ci-fix", "c", "d")]).fixCheck;
  assert.deepEqual([ci?.outsideLastParts, ci?.otherPushes], [[8], true]);
});

test("a push do no check read, whose head a review then read whole, is claimed by a check of its parts, which keeps the fix-up back", () => {
  const answer = pushed(2, "do", "a", "b", { scope: "push", trigger: { questionId: 9, parts: [1] } });
  const unread = task(3, { scope: "fix-check", headAtStart: "b", trigger: { checkFrom: "a", fixTask: 2, fixTasks: [2], parts: [1], doParts: [{ head: "b", parts: [1] }] }, result: { summary: "", rangeUnread: true } });
  const final = task(4, { scope: "final", headAtStart: "b" });
  const r = row({ acceptedHead: "b", parts: [{ n: 1, title: "Part 1", source: "review", blocking: true, state: "planned" }] });
  assert.deepEqual(facts(r, "b", [task(1, {}), answer, unread, final]).fixCheck, { fixTask: 2, fixTasks: [2], checkFrom: "b", parts: [1], doParts: [{ head: "b", parts: [1] }] });
  // Its check read the tree: nothing is due any more, and a part it settled is not claimed.
  const checked = task(5, { scope: "fix-check", headAtStart: "b", trigger: { checkFrom: "b", fixTask: 2, fixTasks: [2], parts: [1], doParts: [{ head: "b", parts: [1] }] } });
  assert.equal(facts(r, "b", [task(1, {}), answer, unread, final, checked]).fixCheck, undefined);
  assert.equal(facts({ ...r, parts: [{ ...r.parts[0]!, state: "fixed", fixedAt: "b" }] }, "b", [task(1, {}), answer, unread, final]).fixCheck, undefined);
});

test("a push that started before the approval and landed after it owes the check; one that landed before it does not, nor does the fix of a merge car", () => {
  const r = row({ approved: { login: "mira", at: "2026-11-29T02:05:00Z", via: "github" } });
  const ci = pushed(2, "ci-fix", "a", "b");
  assert.deepEqual(facts(r, "b", [task(1, {}), ci]).fixCheck?.fixTasks, [2], "the person approved the head under it");
  assert.equal(facts(r, "b", [task(1, {}), { ...ci, endedAt: "2026-11-29T02:04:00Z" }]).fixCheck, undefined);
  const car = facts(row(), "a", [task(1, {}), pushed(2, "ci-fix", "a", "k", { trigger: { carFix: { car: 1, tip: "t", base: "m" } } })]);
  assert.deepEqual([car.fixCheck, car.finalAgain, car.finalCovered, car.ownChecked], [undefined, undefined, true, undefined], "it is kept off the branch");
});

test("a person's push after the approval is never read through the check: the head merges once both the check and the author's commits were read", async () => {
  // A full review at a, AutoCraft's fix a to b, the author's push b to c.
  const full = task(1, {}), fix = pushed(2, "fix", "a", "b", { trigger: { parts: [1] } });
  const parts = [fixedPart(1, "b")];
  const ready = { first: "mira", ready: true };
  const at = (r: ItemRow, tasks: Task[]): PrFacts => ({
    kind: "pr", item: r.item, row: r, now: "2026-11-29T04:00:00Z", question: null, live: { pushing: null, readOnly: [] }, tries: {},
    runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: "c", base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null }, redMain: null,
    ci: { head: "c", state: "green", total: 1, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
    review: facts(r, "c", tasks),
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  });
  const scope = (r: ItemRow, tasks: Task[]) => { const n = next(at(r, tasks)); return n.type === "start-task" ? n.task.scope : n.type; };
  const before = row({ parts, acceptedHead: "b" }), after = row({ parts, acceptedHead: "c" });
  const delta = task(3, { scope: "delta", headAtStart: "c", trigger: { from: "b" }, result: { summary: "", accepted: true } });
  const checkTrigger = facts(after, "c", [full, fix, delta]).fixCheck!;
  assert.equal(checkTrigger.checkFrom, "a");
  assert.equal(scope(before, [full, fix]), "delta", "the author's commits first");
  // The fix was checked at b before the author pushed: that check does not reach c.
  const atB = task(3, { scope: "fix-check", headAtStart: "b", trigger: facts(before, "b", [full, fix]).fixCheck! });
  assert.equal(scope(before, [full, fix, atB]), "delta");
  assert.equal(facts(before, "c", [full, fix, atB]).ownChecked, undefined);
  assert.equal(scope(after, [full, fix, delta]), "fix-check", "their review reads no fix of AutoCraft's");
  assert.equal(scope(after, [full, fix, delta, task(4, { scope: "fix-check", headAtStart: "c", trigger: checkTrigger })]), "merge");
  assert.equal(scope(after, [full, fix, atB, { ...delta, id: 4 }]), "merge");
  // A head a person's command accepted with no review of its commits lies on no way back to a head read whole.
  assert.deepEqual([facts(after, "c", [full, fix]).finalAgain, scope(after, [full, fix])], [true, "final"]);
});

test("a range the check cannot determine or read has the final review due again, and that read ends it", () => {
  const full = task(1, {}), ci = pushed(2, "ci-fix", "a", "b");
  const r = row();
  const trigger = facts(r, "b", [full, ci]).fixCheck!;
  const unread = task(3, { scope: "fix-check", headAtStart: "b", trigger, result: { summary: "", rangeUnread: true } });
  const again = facts(r, "b", [full, ci, unread]);
  assert.deepEqual([again.finalAgain, again.finalCovered, again.fixCheck, again.ownChecked], [true, false, undefined, undefined], "an unread range is no check, and is not checked again");
  const final = task(4, { scope: "final", headAtStart: "b" });
  const read = facts(r, "b", [full, ci, unread, final]);
  assert.deepEqual([read.finalAgain, read.finalCovered, read.ownChecked], [undefined, true, true]);
  // No head read whole lies under the pushes.
  const none = facts(r, "b", [ci]);
  assert.deepEqual([none.finalAgain, none.finalCovered, none.fixCheck], [true, false, undefined]);
  // A fix-up whose parts are planned again left code on the branch that no check is due for.
  const fix = pushed(5, "fix", "a", "b", { trigger: { parts: [1] } });
  assert.equal(facts(row({ parts: [{ ...fixedPart(1, "b"), state: "planned", fixedAt: undefined }] }), "b", [full, fix]).finalAgain, true);
  // A push no task is known for, above the last head read whole, is never taken for read.
  const check = task(3, { scope: "fix-check", headAtStart: "b", trigger });
  const edges = [...ownEdges([], [full, ci]), { from: "b", to: "z" }];
  assert.equal(reviewFacts(r, "z", [full, ci, check], edges).finalAgain, true);
});

test("the pre-merge review is due on a PR the automatic rule approved and the red-main PR, and covers the head through updates and checked pushes only", () => {
  const rule = row({ approved: { ...row().approved!, login: AUTO_RULE, via: "auto" }, parts: [fixedPart(1, "b"), fixedPart(2, "c")] });
  const full = task(1, {});
  const fix = pushed(2, "fix", "a", "b", { trigger: { parts: [1] } });
  const at = (head: string, ts: Task[], r = rule) => facts(r, head, ts).preMerge;
  const fixChecked = task(3, { scope: "fix-check", headAtStart: "b", trigger: facts(rule, "b", [full, fix]).fixCheck! });
  // A person's approval with no change by AutoCraft since: nothing is due.
  assert.equal(at("a", [full], row()), undefined);
  const pre = task(4, { scope: "pre-merge", headAtStart: "b" });
  const later = pushed(5, "fix", "b", "c", { trigger: { parts: [2] } });
  const update = pushed(6, "update", "c", "d");
  const tasks = [full, fix, fixChecked, pre, later, update];
  assert.deepEqual(at("b", [full, fix, fixChecked]), { due: true, covered: false });
  assert.deepEqual(at("b", [full, fix, fixChecked, pre]), { due: true, covered: true });
  // A fix-up of its findings breaks the cover until a check read it; an update keeps it.
  assert.deepEqual(at("d", tasks), { due: true, covered: false });
  const laterTrigger = facts(rule, "d", tasks).fixCheck!;
  assert.deepEqual([laterTrigger.checkFrom, laterTrigger.fixTasks], ["b", [5]], "the pre-merge review read the whole change at b");
  const laterChecked = task(7, { scope: "fix-check", headAtStart: "d", trigger: laterTrigger });
  assert.deepEqual(at("d", [...tasks, laterChecked]), { due: true, covered: true });
  // A CI fix after it owes a new pre-merge review.
  const ciFix = pushed(8, "ci-fix", "d", "e");
  assert.deepEqual(at("e", [...tasks, laterChecked, ciFix]), { due: true, covered: false });
  // A conflict merge keeps the cover, except one that ran on an option AutoCraft took for itself (no person read that option); a plain
  // update or conflict merge AutoCraft took for itself carries no option and keeps it.
  const conflict = (via: "github" | "auto", chose?: string) => pushed(9, "conflict", "b", "c", { requestedBy: { login: via === "auto" ? "automatic merge rule" : "mira", at: full.createdAt, via }, ...(chose ? { trigger: { chose } } : {}) });
  assert.equal(at("c", [full, fix, fixChecked, pre, conflict("github")])?.covered, true);
  assert.equal(at("c", [full, fix, fixChecked, pre, conflict("auto")])?.covered, true);
  assert.equal(at("c", [full, fix, fixChecked, pre, conflict("auto", "Keep both sides.")])?.covered, false);
  // The red-main PR, which no full or final review reads, keeps it under a person's approval, and its CI fixes owe no check.
  const red = facts(row(), "b", [pushed(2, "ci-fix", "a", "b")], false, true);
  assert.deepEqual([red.preMerge, red.fixCheck, red.finalAgain], [{ due: true, covered: false }, undefined, undefined]);
  // A quiet PR gets none, and only its fix-ups are checked.
  const quiet = (t: Task) => facts(row({ parts: [fixedPart(1, "b")] }), "b", [full, t], true);
  assert.deepEqual([quiet(fix).preMerge, quiet(fix).fixCheck?.fixTasks], [undefined, [2]]);
  assert.deepEqual([quiet(pushed(2, "ci-fix", "a", "b")).preMerge, quiet(pushed(2, "ci-fix", "a", "b")).fixCheck], [undefined, undefined]);
  // The base branch the newest covering review read its diff against comes with the cover.
  const read = (id: number, base: string) => task(id, { scope: "pre-merge", headAtStart: "b", state: "done", outcome: "replied", result: { summary: "", base } });
  assert.deepEqual(at("b", [full, fix, fixChecked, read(4, "main"), read(9, "release")]), { due: true, covered: true, base: "release" });
});

test("reviews from before the one check keep their cover: a check of one fix-up, and a done pre-merge review", () => {
  const full = task(1, {}), fix = pushed(2, "fix", "a", "b", { trigger: { parts: [1] } });
  const r = row({ parts: [fixedPart(1, "b")] });
  const old = task(3, { scope: "fix-check", headAtStart: "b", trigger: { fixTask: 2, parts: [1] } });
  const checked = facts(r, "b", [full, fix, old]);
  assert.deepEqual([checked.fixCheck, checked.finalCovered, checked.ownChecked], [undefined, true, true]);
  // The CI fix on top is checked from the full review's head: the old check read one push, not the whole change.
  assert.deepEqual([facts(r, "c", [full, fix, old, pushed(4, "ci-fix", "b", "c")]).fixCheck?.checkFrom, facts(r, "c", [full, fix, old, pushed(4, "ci-fix", "b", "c")]).fixCheck?.fixTasks], ["a", [4]]);
  const ci = pushed(4, "ci-fix", "b", "c"), pre = task(5, { scope: "pre-merge", headAtStart: "c", result: { summary: "", base: "main" } });
  const covered = facts(r, "c", [full, fix, old, ci, pre]);
  assert.deepEqual([covered.fixCheck, covered.finalCovered, covered.preMerge, covered.ownCheckedBase], [undefined, true, { due: false, covered: true, base: "main" }, "main"]);
  assert.equal(facts(r, "d", [full, fix, old, ci, pre, pushed(6, "update", "c", "d")]).finalCovered, true, "the unchecked CI fix under it was read");
});

test("CI reads transient only when every failing check timed out or was cancelled, and optional checks do not count", () => {
  const run = (name: string, conclusion: string, id = 7) => storedCheck({ __typename: "CheckRun", name, status: "COMPLETED", conclusion, checkSuite: { workflowRun: { databaseId: id } } });
  const read = (checks: ReturnType<typeof run>[], optional: string[] = []) =>
    ciSummary({ head: "h", stored: { head: "h", overall: "failure", checks }, optional, noCi: false, approvedRunsPending: false });
  const timedOut = read([run("test", "TIMED_OUT"), run("lint", "SUCCESS")]);
  assert.deepEqual([timedOut.state, timedOut.transient, timedOut.failingRunIds], ["red", true, ["7"]]);
  assert.equal(read([run("test", "TIMED_OUT"), run("build", "FAILURE", 8)]).transient, false);
  assert.equal(read([run("test", "FAILURE"), run("lint", "SUCCESS")], ["test"]).state, "green");
  assert.equal(read([run("sonarcloud / Tests 3/4", "FAILURE"), run("lint", "SUCCESS")], ["sonarcloud / *"]).state, "green", "a prefix entry matches the workflow's shards");
  assert.equal(ciSummary({ head: "new", stored: { head: "h", overall: "success", checks: [run("lint", "SUCCESS")] }, optional: [], noCi: false, approvedRunsPending: false }).state, "unread", "a reading at an older head leaves the head unread");
});

test("fork runs after a delta review accepted the author's change to .github/ wait for a person, with no approve-runs effect", async () => {
  // mira approved at a; the fork author pushed b, which a delta review accepted; the row's accepted head moved to b.
  const r = row({ acceptedHead: "b" });
  const delta = task(3, { scope: "delta", headAtStart: "b", trigger: { from: "a" }, result: { summary: "", accepted: true } });
  const diff = (path: string, line: string) => `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n+${line}\n`;
  const reads: string[] = [];
  const read = (after: string): OwnDiffReader => async (_repo, _n, _base, from, to) => { reads.push(`${from}..${to}`); return { ok: true, before: diff(".github/workflows/ci.yml", "on: push"), after }; };
  const changed = await workflowsSinceSeen(read(diff(".github/workflows/ci.yml", "run: curl evil")), { row: r, head: "b", baseRef: "main", edges: [], tasks: [task(1, {}), delta] });
  assert.equal(changed, true);
  assert.deepEqual(reads, ["a..b"]);
  // The same workflow file in both diffs: the later commits did not touch it.
  // (Answers are kept by item and heads, so each case is its own PR.)
  const pr2 = row({ item: { repo: "app", number: 2 }, acceptedHead: "b" });
  assert.equal(await workflowsSinceSeen(read(diff(".github/workflows/ci.yml", "on: push") + diff("src/x.ts", "y")), { row: pr2, head: "b", baseRef: "main", edges: [], tasks: [delta] }), false);
  // A delta the person commanded after has been seen; an unreadable diff counts as touching.
  assert.equal(await workflowsSinceSeen(read(""), { row: row({ acceptedHead: "b", approved: { login: "mira", at: "2026-11-29T03:00:00Z", via: "github" } }), head: "b", baseRef: "main", edges: [], tasks: [delta] }), false);
  assert.equal(await workflowsSinceSeen(async () => ({ ok: false, error: "gone" }), { row: row({ item: { repo: "app", number: 3 }, acceptedHead: "b" }), head: "b", baseRef: "main", edges: [], tasks: [delta] }), true);

  const ci = { head: "b", state: "unreported" as const, total: 0, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true as const, forkRunsAwaiting: true, forkApprovalRefused: null, touchesWorkflows: changed };
  const ready = { first: "mira", ready: true };
  const f: PrFacts = {
    kind: "pr", item: r.item, row: r, now: "2026-11-29T04:00:00Z", question: null, live: { pushing: null, readOnly: [] }, tries: {},
    runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: "b", base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: true, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null, ci,
    review: { headAccepted: true, fullCovered: true, finalCovered: true, reviewDone: false, lastReviewTaskId: 3, recommendation: null, recommendationTaskId: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  };
  const n = next(f);
  assert.equal(n.type, "wait");
  assert.equal(n.type === "wait" && n.wait.kind, "github");
  assert.ok(n.type === "wait" && !n.effects.some((e) => e.kind === "approve-runs"));
});

test("a red-main branch name alone does not make a PR the red-main PR: our open effect must name it and its head must be ours", () => {
  const sha = "a".repeat(40), branch = `autocraft/red-main-${sha}`;
  const opened = new Map([["app", { repo: "app", number: 7 }]]);
  const prs = [
    { item: { repo: "app", number: 7 }, headRef: branch, headRepo: "bot/app" },
    { item: { repo: "app", number: 8 }, headRef: branch, headRepo: "mallory/app" },
    { item: { repo: "lib", number: 7 }, headRef: branch, headRepo: "bot/lib" },
  ];
  assert.deepEqual([...redMainPrs(prs, opened, "bot")], [["app#7", sha]]);
  // The named PR with its head in a stranger's fork, or with no known pipeline account, is not ours.
  assert.equal(redMainPrs([{ ...prs[0]!, headRepo: "mallory/app" }], opened, "bot").size, 0);
  assert.equal(redMainPrs([prs[0]!], opened, null).size, 0);
});

/**
 * A goal review PR after a full review at a. `withDelta`: at head b, after a delta review that accepted the author's commits up to
 * b; else still at head a, with the full review alone.
 */
function goalReviewAfterDelta(recommendation: NonNullable<NonNullable<Task["result"]>["recommendation"]>, withDelta: boolean): PrFacts {
  const r = row({ goal: "review", fullReview: false, approved: null, acceptedHead: withDelta ? "b" : "a" });
  const head = withDelta ? "b" : "a";
  const full = task(1, { headAtStart: "a", result: { summary: "One finding.", findings: [{ title: "A bound is off by one", detail: "", blocking: false }], recommendation } });
  const delta = task(2, { scope: "delta", headAtStart: "b", trigger: { from: "a" }, createdAt: "2026-11-29T03:00:00Z", result: { summary: "", accepted: true } });
  const ci = { head, state: "green" as const, total: 1, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true as const, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false };
  const ready = { first: "mira", ready: true };
  return {
    kind: "pr", item: r.item, row: r, now: "2026-11-29T04:00:00Z", question: null, live: { pushing: null, readOnly: [] }, tries: {},
    runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head, base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: true, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null, ci,
    review: reviewFacts(r, head, withDelta ? [full, delta] : [full], []),
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  };
}

test("a goal review's recommendation question keeps the full review's recommendation after an accepted delta review", () => {
  const rec = { text: "Fix 1, then merge.", commands: [{ word: "fix" as const, parts: [1] }, { word: "merge" as const, fullReview: false }] };
  const n = next(goalReviewAfterDelta(rec, true));
  assert.equal(n.type, "ask");
  if (n.type !== "ask") return;
  assert.equal(n.ask.kind, "recommendation");
  assert.equal(n.ask.text, rec.text);
  assert.deepEqual(n.ask.recommendation, rec.commands, "a yes runs the full review's commands, not a plain merge");
  assert.ok(n.ask.cause.kind === "recommendation" && n.ask.cause.taskId === 2, "the newest review is the cause, so a newer one replaces the question");
});

test("a full review's ask author after an accepted delta review of the author's push runs a full review, not the old ask again", () => {
  const rec = { text: "The panel is not wired in.", commands: [{ word: "ask-author" as const, words: "Please wire the panel." }] };
  const before = next(goalReviewAfterDelta(rec, false));
  assert.ok(before.type === "wait" && before.wait.kind === "author" && before.effects.some((e) => e.kind === "ask-author"), "the full review alone asks the author");
  const after = next(goalReviewAfterDelta(rec, true));
  assert.ok(after.type === "start-task" && after.task.kind === "review" && after.task.scope === "full", "the new head is judged before anyone is asked");
});

test("after a fix and an accepted author push, the question no longer recommends the fix that was made", () => {
  const rec = { text: "Fix 1, then merge.", commands: [{ word: "fix" as const, parts: [1] }, { word: "merge" as const, fullReview: false }] };
  const f = goalReviewAfterDelta(rec, true);
  // AutoCraft pushed c for part 1, then the author pushed d, which a delta review accepted.
  const parts = [{ n: 1, title: "A bound is off by one", source: "review" as const, blocking: false, state: "fixed" as const, fixedAt: "c" }];
  const full = task(1, { result: { summary: "", recommendation: rec } });
  const fix = task(2, { kind: "fix", scope: null, pushes: true, outcome: "pushed", trigger: { parts: [1] }, pushedHead: "c" });
  const delta = task(3, { scope: "delta", headAtStart: "d", trigger: { from: "c" }, result: { summary: "", accepted: true } });
  const r = { ...f.row, parts, acceptedHead: "d" };
  const n = next({ ...f, row: r, github: { ...f.github, head: "d" }, ci: { ...f.ci, head: "d" }, review: reviewFacts(r, "d", [full, fix, delta], []) });
  assert.ok(n.type === "ask" && n.ask.kind === "recommendation");
  assert.deepEqual(n.ask.recommendation.map((c) => c.word), ["merge"]);
  assert.notEqual(n.ask.text, rec.text);
});

test("loadFacts populates ci.tests from parsed head logs and keeps check:<name> when a check named no test (#1562)", async () => {
  const { installFactsDeps, loadFacts } = await import("../src/item/facts.ts");
  const { savePrHeadFailures } = await import("../src/data/merge/index.ts");
  const { T0, T1, world } = await import("./world-db.ts");
  const w = await (await world()).repo();
  const head = "1562".padEnd(40, "a");
  try {
    installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }) });
    await w.pr(1, { head, ci: "failure" });
    await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = 1").run();
    await w.db.prepare("UPDATE pr_checks SET checks = ? WHERE repo = 'app' AND number = 1").run(
      JSON.stringify([
        { name: "AutoCraft CI", state: "failure", conclusion: "failure" },
        { name: "lint", state: "failure", conclusion: "failure" },
      ]),
    );
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, accepted_head, updated_at)
      VALUES ('app', 1, 'pr', 'working', 'merge', 'op', ?, 'github', ?, ?)`).run(T0, head, T0);
    await savePrHeadFailures(w.db, {
      repo: "app",
      headSha: head,
      state: "read",
      keys: {
        "AutoCraft CI": { steps: [{ step: "test", keys: ["test suite::alpha"], targets: [], crash: false }], tests: ["suite::alpha"], summary: ["suite::alpha"], bad: null, runId: null },
        lint: { steps: [{ step: "lint", keys: [], targets: [], crash: false }], tests: [], summary: null, bad: null, runId: 10 },
      },
      reason: null,
      readAt: T0,
    });
    const f = await loadFacts(w.db, { repo: "app", number: 1 }, T1);
    assert.ok(f && f.kind === "pr");
    assert.deepEqual(f.ci.tests, [
      { id: "suite::alpha", check: "AutoCraft CI" },
      { id: "check:lint", check: "lint" },
    ]);
    const ready = { first: "op", ready: true };
    const n = next({
      ...f,
      runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready },
      pods: { workspace: true, build: true },
      review: { ...f.review, fullCovered: true, finalCovered: true },
    });
    assert.ok(n.type === "start-task" && n.task.kind === "ci-fix", JSON.stringify(n));
    assert.deepEqual(n.task.trigger.failingTests, ["suite::alpha", "check:lint"]);
  } finally {
    installFactsDeps({});
    w.close();
  }
});

/**
 * An approved merge PR whose stored checks at its head say `checksDraft` and whose item row says `itemDraft`, then an item read
 * that began after the checks were fetched with `readDraft`: its facts and next().
 */
async function draftAfterRead(checksDraft: number, itemDraft: number, readDraft: number) {
  const { installFactsDeps, loadFacts } = await import("../src/item/facts.ts");
  const { loadItems, saveItems } = await import("../src/data/mirror/index.ts");
  const { T0, world } = await import("./world-db.ts");
  const w = await (await world()).repo();
  const head = "2194".padEnd(40, "a");
  try {
    installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }) });
    await w.pr(1, { head });
    await w.db.prepare("UPDATE items SET base_ref = 'main', is_draft = ? WHERE repo = 'app' AND number = 1").run(itemDraft);
    await w.db.prepare("UPDATE pr_checks SET is_draft = ? WHERE repo = 'app' AND number = 1").run(checksDraft);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, accepted_head, updated_at)
      VALUES ('app', 1, 'pr', 'working', 'merge', 'op', ?, 'github', ?, ?)`).run(T0, head, T0);
    // The checks were fetched at T1 (world-db); the item read begins a day later.
    const stored = (await loadItems(w.db, [{ repo: "app", number: 1 }], "full")).get("app#1")!;
    await saveItems(w.db, [{ repo: "app", kind: "pr", detail: "full", row: { ...stored, is_draft: readDraft }, comments: [] }], { readAt: "2026-01-03T00:00:00Z" });
    const f = await loadFacts(w.db, { repo: "app", number: 1 }, "2026-01-03T00:01:00Z");
    assert.ok(f && f.kind === "pr");
    const ready = { first: "op", ready: true };
    return { draft: f.github.draft, next: next({ ...f, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, pods: { workspace: true, build: true } }) };
  } finally {
    installFactsDeps({});
    w.close();
  }
}

test("a PR marked ready after its checks were read as a draft goes on (#2194)", async () => {
  const { draft, next: n } = await draftAfterRead(1, 1, 0);
  assert.equal(draft, false);
  assert.ok(!(n.type === "wait" && n.why === "Draft: waits until marked ready"), JSON.stringify(n));
});

test("a PR turned into a draft after its checks were read as ready waits for its author (#2194)", async () => {
  const { draft, next: n } = await draftAfterRead(0, 0, 1);
  assert.equal(draft, true);
  assert.ok(n.type === "wait" && n.wait.kind === "author" && n.wait.detail.what === "ready", JSON.stringify(n));
});

test("a push do that answered the review's recommendation owes a fix-check, and counts as made once it is checked", () => {
  const goalReview = row({ goal: "review", fullReview: false, approved: null, acceptedHead: "b" });
  const full = task(1, { result: { summary: "", recommendation: { text: "Fix 1 and 3, then merge.", commands: [{ word: "fix", parts: [1, 3] }, { word: "merge", fullReview: false }] } } });
  const answer = task(2, { kind: "do", scope: "push", pushes: true, outcome: "pushed", headAtStart: "a", pushedHead: "b", trigger: { questionId: 9, parts: [1, 3] } });
  const edges = ownEdges([], [full, answer]);
  const owed = reviewFacts(goalReview, "b", [full, answer], edges);
  assert.deepEqual(owed.fixCheck, { fixTask: 2, fixTasks: [2], checkFrom: "a", parts: [1, 3], doParts: [{ head: "b", parts: [1, 3] }], otherPushes: true });
  assert.equal(owed.fixedSince, undefined);
  const check = task(3, { scope: "fix-check", headAtStart: "b", trigger: { fixTask: 2, parts: [1, 3], doHead: "b" } });
  const done = reviewFacts(goalReview, "b", [full, answer, check], edges);
  assert.equal(done.fixCheck, undefined);
  assert.equal(done.fixedSince, true);
  // A do that answered no recommendation owes nothing.
  const plain = { ...answer, trigger: {} };
  assert.equal(reviewFacts(goalReview, "b", [full, plain], ownEdges([], [full, plain])).fixCheck, undefined);
  // On an approved merge a pre-merge review's cover reaches past the do only once it is checked, and the merge waits for that check.
  const merging = row({ fullReview: false, acceptedHead: "b" });
  const pre = task(4, { scope: "pre-merge", headAtStart: "a" });
  const unchecked = reviewFacts(merging, "b", [full, answer, pre], edges);
  assert.deepEqual([unchecked.fixCheck?.doParts, unchecked.preMerge?.covered], [[{ head: "b", parts: [1, 3] }], undefined]);
  const covered = reviewFacts(merging, "b", [full, answer, pre, check], edges);
  assert.deepEqual([covered.fixCheck, covered.finalCovered, covered.preMerge?.covered], [undefined, true, true]);
});

test("a do's owed fix-check ends with a later full review or with its push taken away, not with a delta review", () => {
  const goalReview = row({ goal: "review", fullReview: false, approved: null, acceptedHead: "b" });
  const full = task(1, { result: { summary: "", recommendation: { text: "Fix 1 and 3, then merge.", commands: [{ word: "fix", parts: [1, 3] }, { word: "merge", fullReview: false }] } } });
  const answer = task(2, { kind: "do", scope: "push", pushes: true, outcome: "pushed", headAtStart: "a", pushedHead: "b", trigger: { questionId: 9, parts: [1, 3] } });
  const edges = ownEdges([], [full, answer]);
  // The branch went back under the do's push: the accepted head moved with it, and the push is not checked.
  const back = { ...goalReview, acceptedHead: "a" };
  assert.equal(reviewFacts(back, "a", [full, answer], edges).fixCheck, undefined);
  // The author then pushed c on top of the branch's old head, and a delta review from there accepted it: the push stays taken away.
  const fromBack = task(5, { scope: "delta", headAtStart: "c", trigger: { from: "a" }, result: { summary: "", accepted: true } });
  assert.equal(reviewFacts({ ...goalReview, acceptedHead: "c" }, "c", [full, answer, fromBack], edges).fixCheck, undefined);
  // A delta review of the commits after the do's push judges only those commits: the do is still checked.
  const delta = task(3, { scope: "delta", headAtStart: "c", trigger: { from: "b" }, result: { summary: "", accepted: true } });
  const after = { ...goalReview, acceptedHead: "c" };
  assert.deepEqual(reviewFacts(after, "c", [full, answer, delta], edges).fixCheck, { fixTask: 2, fixTasks: [2], checkFrom: "a", parts: [1, 3], doParts: [{ head: "b", parts: [1, 3] }], otherPushes: true });
  // A full review after it judged the whole head.
  const again = task(4, { scope: "full", headAtStart: "b" });
  assert.equal(reviewFacts(goalReview, "b", [full, answer, again], edges).fixCheck, undefined);
});
