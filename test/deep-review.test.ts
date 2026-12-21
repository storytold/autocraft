// The deep review (review scope `deep`): `deep review` queues one beside the item's goal and approval, a second one while it is
// live only answers, and `stop deep review` cancels it; while it is live only the merge step waits; its first turn sees nothing
// people wrote, and its report is not run again once kept; its findings are kept only with a run, a blocking one is planned on an
// approved PR, and a known one promotes its part; a failed run ends it at once with a reply and no question.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ItemEvent, ItemRow, Part, PrFacts } from "../src/item/contract.ts";
import { next } from "../src/item/next.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { applicable, applyCommands } from "../src/commands/apply.ts";
import { parse } from "../src/commands/parse.ts";
import { commandsOf } from "../src/commands/request.ts";
import { reviewEnd, reviewKind } from "../src/task/kinds/review.ts";
import { deepBlindPrompt, deepPasses, mergedReport, type BlindReport } from "../src/task/review/deep.ts";
import type { PassContext, SessionInput, SessionReport, Task } from "../src/task/contract.ts";

const NOW = "2026-12-21T10:00:00.000Z";
const REPO = "acme/widget";
const PR = { repo: REPO, number: 7 };
const HEAD = "aaa1111aaa1111aaa1111aaa1111aaa1111aaa11";
const MIRA = { login: "mira", at: "2026-12-21T09:00:00.000Z", via: "github" as const };
const ready = { first: "mira", ready: true };

const row = (over: Partial<ItemRow> = {}): ItemRow => ({
  item: PR, kind: "pr", state: "idle", goal: "merge", fullReview: false, started: MIRA, approved: MIRA,
  acceptedHead: HEAD, seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
  mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: NOW, ...over,
});

const facts = (r: ItemRow, over: Partial<PrFacts> = {}): PrFacts => ({
  kind: "pr", item: PR, row: r, now: NOW, question: null, live: { pushing: null, readOnly: [] },
  tries: {}, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {},
  pods: { workspace: true, build: true }, paused: {}, infra: {},
  github: { state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
  landing: { to: "branch", why: null, resolution: null },
  redMain: null,
  ci: { head: HEAD, state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
  review: { headAccepted: true, fullCovered: true, finalCovered: true, reviewDone: true, lastReviewTaskId: 12, recommendation: null, recommendationTaskId: null },
  merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  ...over,
});

const deepTask = (over: Partial<Task> = {}): Task => ({
  id: 51, item: PR, kind: "review", scope: "deep", pushes: false, instruction: null, trigger: { replyTo: { via: "github" } }, requestedBy: MIRA,
  headAtStart: HEAD, state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null,
  sessionId: null, createdAt: NOW, endedAt: null, ...over,
});

const commandsFor = (text: string) => {
  const p = parse(text, { repo: REPO });
  assert.notEqual(p.kind, "ambiguous", text);
  return commandsOf(p as Exclude<typeof p, { kind: "ambiguous" }>, { repo: REPO, parts: null });
};

const ended: ItemEvent = { item: PR, at: NOW, kind: "run-ended", taskId: 51, runId: 1 };
const running = (task: Task) => ({ pushing: null, readOnly: [{ task, claimed: true }] });

const blindFinding = (over: Record<string, unknown> = {}) => ({
  title: "Empty sheet indexes row 0", detail: "row() reads rows[0] on an empty sheet.", class: "regression", file: "src/table.rs", line: 88,
  repro: { command: "cargo test --jobs 4 empty_sheet", output: "thread 'empty_sheet' panicked: index out of bounds", test: { path: "tests/it/empty.rs", content: "#[test]\nfn empty_sheet() { Sheet::new().row(0); }" } },
  ...over,
});
const blind = (findings: unknown[]): BlindReport => ({ call: "901", summary: "Built and ran the table tests.", build: ["cargo build --jobs 4"], checked: "Ran empty, one and many rows.", findings });

test("deep review queues one beside the goal and approval, a second start answers, and stop deep review cancels it", () => {
  for (const text of ["deep review", "review with build"]) {
    const a = applyCommands(row(), commandsFor(text), MIRA, { question: null, head: HEAD, live: { pushing: null, readOnly: [] } });
    assert.deepEqual(a.tasks.map((t) => [t.kind, t.scope, t.pushes, t.headAtStart]), [["review", "deep", false, HEAD]], text);
    assert.deepEqual([a.row.goal, a.row.approved?.login], ["merge", "mira"], "the goal and the approval stay");
  }
  const again = applyCommands(row(), commandsFor("deep review"), MIRA, { question: null, head: HEAD, live: running(deepTask()) });
  assert.equal(again.tasks.length, 0);
  assert.match(again.line, /already running \(task 51/);
  const stop = applyCommands(row(), commandsFor("stop deep review"), MIRA, { question: null, head: HEAD, live: running(deepTask()) });
  assert.deepEqual([stop.cancel, stop.row.goal, stop.row.approved?.login], [[51], "merge", "mira"]);
  assert.equal(applicable(row({ kind: "issue", item: { repo: REPO, number: 9 } }), commandsFor("deep review")).ok, false);
});

test("a live deep review holds only the merge step: other work goes on, and the merge waits until it ends", () => {
  // Nothing else to do: the merge step waits for it, running or queued, and the PR does not join the queue.
  const merging = next(facts(row(), { live: running(deepTask()) }));
  assert.deepEqual([merging.type, merging.type === "done" ? merging.state : null], ["done", "working"]);
  assert.match(merging.why, /deep review task 51/);
  const queued = next(facts(row(), { live: { pushing: null, readOnly: [{ task: deepTask({ state: "queued" }), claimed: false }] } }));
  assert.notEqual(queued.type, "merge");
  assert.match(queued.why, /deep review task 51/);
  // Other work starts beside it: a planned part is fixed.
  const part: Part = { n: 2, title: "Bounds check", source: "review", blocking: true, state: "planned", taskId: 12 };
  const fixing = next(facts(row({ parts: [part] }), { live: running(deepTask()) }));
  assert.equal(fixing.type === "start-task" ? fixing.task.kind : fixing.type, "fix");
  // Without it, the PR goes to the merge queue.
  assert.equal(next(facts(row())).type, "merge");
});

test("the blind turn gets nothing people wrote, and a kept first-turn report is not run again", async () => {
  const sentinel = { title: "SENTINEL-TITLE-7731", body: "SENTINEL-BODY-7732", part: "SENTINEL-PART-7733" };
  const input: SessionInput = {
    task: deepTask(), item: { title: sentinel.title, body: sentinel.body, comments: [] }, diff: "diff --git a/src/table.rs b/src/table.rs\n", ciLogs: [], instruction: "",
    parts: [{ n: 1, title: sentinel.part, source: "review", blocking: false, state: "listed", taskId: 12 }], ownerStatements: [], earlier: null, context: null,
  };
  const prompt = deepBlindPrompt(input);
  for (const s of Object.values(sentinel)) assert.ok(!prompt.includes(s), `${s} reached the blind prompt`);

  const turns: string[] = [];
  const ctx = (saved: unknown): PassContext => ({
    task: input.task, input, saved, place: async () => {}, save: async () => {}, treeChanged: () => false, stalled: async () => null, withdraw: async () => {},
    turn: async (_p, _as, _resume, o) => {
      turns.push(o?.key ?? "");
      return { callId: "901", report: { outcome: "replied", summary: "Ran.", ...({ findings: [blindFinding()], build: [], checked: "" } as object) } as SessionReport, cost: 0.5, ms: 1 };
    },
  });
  const fresh = await deepPasses(ctx(null), reviewKind);
  assert.deepEqual(turns, ["blind"]);
  const kept = await deepPasses(ctx({ deep: { blind: blind([blindFinding()]) } }), reviewKind);
  assert.deepEqual(turns, ["blind"], "the kept report is not asked again");
  for (const plan of [fresh, kept]) {
    assert.ok("prompt" in plan);
    assert.equal(plan.resume, "901", "the second turn continues the first turn's session");
    // The second turn is no longer blind: it compares with the author's text.
    assert.ok(plan.prompt.includes(sentinel.body) && plan.prompt.includes(sentinel.part));
  }
});

test("deep findings: kept only with a run, a blocking one planned on an approved PR, and a known one promoting its part", () => {
  const listed: Part = { n: 3, title: "Header drawn twice", source: "review", blocking: false, state: "listed", file: "src/view.rs", line: 40, taskId: 12 };
  const known = blindFinding({ title: "Header redraw on resize", file: "src/view.rs", line: 41, repro: { command: "cargo test resize", output: "header drawn 2 times" } });
  const noRun = { title: "Maybe slow", detail: "d", class: null, severity: "low", file: "src/table.rs", line: 3 };
  // The second turn runs the first turn's unrun finding again: it is kept once and not counted as left out.
  const rerun = { ...noRun, repro: { command: "cargo bench rows", output: "3.1 s for 10 rows" } };
  const compare = { outcome: "replied", summary: "One regression, shown by a run.", known: [{ finding: 2, part: 3 }], findings: [rerun, { title: "Reading only", detail: "d", file: "src/a.rs", line: 1 }], platform: [{ check: "Open an empty sheet on macOS", why: "the toolkit's empty-state redraw" }] } as unknown as SessionReport;
  const before = row({ parts: [listed] });
  const input = { parts: before.parts, standing: null, context: null, diff: null } as unknown as SessionInput;
  const task = deepTask();
  const end = reviewEnd(task, mergedReport(blind([blindFinding(), known, noRun]), compare, before.parts), input);
  assert.ok(end.end === "outcome" && end.outcome === "replied");
  const r = end.result;
  assert.deepEqual(r.findings?.map((f) => [f.n, f.title, f.blocking]), [[4, "Empty sheet indexes row 0", true], [3, "Header drawn twice", true], [5, "Maybe slow", false]]);
  assert.match(r.findings![0]!.detail, /cargo test --jobs 4 empty_sheet[\s\S]*Start the fix from this test/);
  assert.match(r.checked ?? "", /1 finding without a run/);
  assert.deepEqual(r.platformChecks, ["Open an empty sheet on macOS (the toolkit's empty-state redraw)"]);
  assert.match(r.reply ?? "", /^Deep review/m);

  const after = applyIntent(before, ended, { facts: facts(before, { live: running(task) }), task, end }).row;
  const parts = new Map(after.parts.map((p) => [p.n, p]));
  assert.deepEqual([parts.get(3)?.state, parts.get(3)?.blocking], ["planned", true], "the known part is promoted");
  assert.deepEqual([parts.get(4)?.state, parts.get(4)?.blocking], ["planned", true]);
  const n = next(facts(after));
  assert.equal(n.type === "start-task" ? n.task.kind : n.type, "fix", "the merge waits for the blocking fixes");
});

test("a failed deep review ends at once: its starter hears why, nothing is asked and the merge goes on", () => {
  const task = deepTask();
  const it = applyIntent(row(), ended, { facts: facts(row(), { live: running(task) }), task, end: { end: "outcome", outcome: "failed", why: "the build ran out of memory" } });
  assert.deepEqual(it.moves.map((m) => [m.id, m.patch.state, m.patch.outcome]), [[51, "done", "failed"]]);
  assert.equal(it.asks.length, 0);
  assert.ok(it.effects.some((e) => e.kind === "comment" && /could not be done: the build ran out of memory/.test(e.body)));
});
