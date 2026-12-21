// The deep review (review scope `deep`): `deep review` queues one beside the item's goal and approval, and a second one while it is
// live only answers; a merge approved meanwhile waits for it; its findings are kept only with a run that shows them, and a blocking
// one is planned on an approved PR, so the merge waits for its fix.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ItemEvent, ItemRow, PrFacts } from "../src/item/contract.ts";
import { next } from "../src/item/next.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { applicable, applyCommands } from "../src/commands/apply.ts";
import { parse } from "../src/commands/parse.ts";
import { commandsOf } from "../src/commands/request.ts";
import { reviewEnd } from "../src/task/kinds/review.ts";
import { mergedReport, type BlindReport } from "../src/task/review/deep.ts";
import type { SessionReport, Task } from "../src/task/contract.ts";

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
  id: 51, item: PR, kind: "review", scope: "deep", pushes: false, instruction: null, trigger: {}, requestedBy: MIRA,
  headAtStart: HEAD, state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null,
  sessionId: null, createdAt: NOW, endedAt: null, ...over,
});

const commandsFor = (text: string) => {
  const p = parse(text, { repo: REPO });
  assert.notEqual(p.kind, "ambiguous", text);
  return commandsOf(p as Exclude<typeof p, { kind: "ambiguous" }>, { repo: REPO, parts: null });
};

test("deep review queues one deep review beside the goal and approval, and a second start answers with its status", () => {
  for (const text of ["deep review", "review with build"]) {
    const a = applyCommands(row(), commandsFor(text), MIRA, { question: null, head: HEAD, live: { pushing: null, readOnly: [] } });
    assert.deepEqual(a.tasks.map((t) => [t.kind, t.scope, t.pushes, t.headAtStart]), [["review", "deep", false, HEAD]], text);
    assert.deepEqual([a.row.goal, a.row.approved?.login], ["merge", "mira"], "the goal and the approval stay");
  }
  const live = { pushing: null, readOnly: [{ task: deepTask(), claimed: true }] };
  const again = applyCommands(row(), commandsFor("deep review"), MIRA, { question: null, head: HEAD, live });
  assert.equal(again.tasks.length, 0);
  assert.match(again.line, /already running \(task 51/);
  // An issue gets no deep review.
  assert.equal(applicable(row({ kind: "issue", item: { repo: REPO, number: 9 } }), commandsFor("deep review")).ok, false);
  // While it runs, the approved merge waits for it.
  const waiting = next(facts(row(), { live }));
  assert.equal(waiting.type === "done" ? waiting.state : waiting.type, "working");
});

test("a deep review keeps findings a run shows, and its blocking one holds the merge until it is fixed", () => {
  const blind: BlindReport = {
    call: "901", summary: "Built and ran the table tests.", build: ["cargo build --jobs 4"], checked: "Ran empty, one and many rows.",
    findings: [{
      title: "Empty sheet indexes row 0", detail: "row() reads rows[0] on an empty sheet.", class: "regression", file: "src/table.rs", line: 88,
      repro: { command: "cargo test --jobs 4 empty_sheet", output: "thread 'empty_sheet' panicked: index out of bounds", test: { path: "tests/it/empty.rs", content: "#[test]\nfn empty_sheet() { Sheet::new().row(0); }" } },
    }],
  };
  // The second turn reports a finding by reading only: it is left out.
  const compare = { outcome: "replied", summary: "One regression, shown by a run.", findings: [{ title: "Maybe slow", detail: "d", class: null, severity: "low", file: "src/table.rs", line: 3 }], platform: [{ check: "Open an empty sheet on macOS", why: "the toolkit's empty-state redraw" }] } as unknown as SessionReport;
  const task = deepTask();
  const end = reviewEnd(task, mergedReport(blind, compare, []));
  assert.ok(end.end === "outcome" && end.outcome === "replied");
  const r = end.result;
  assert.deepEqual(r.findings?.map((f) => [f.title, f.blocking]), [["Empty sheet indexes row 0", true]]);
  assert.match(r.findings![0]!.detail, /cargo test --jobs 4 empty_sheet/);
  assert.match(r.findings![0]!.detail, /Start the fix from this test/);
  assert.match(r.checked ?? "", /1 finding without a run/);
  assert.deepEqual(r.platformChecks, ["Open an empty sheet on macOS (the toolkit's empty-state redraw)"]);
  assert.match(r.reply ?? "", /Deep review/);
  assert.ok(r.prReview === undefined || r.prReview.body.includes("Checks for a person"));

  const ended: ItemEvent = { item: PR, at: NOW, kind: "run-ended", taskId: task.id, runId: 1 };
  const before = row();
  const after = applyIntent(before, ended, { facts: facts(before, { live: { pushing: null, readOnly: [{ task, claimed: true }] } }), task, end }).row;
  assert.deepEqual(after.parts.map((p) => [p.title, p.state, p.blocking]), [["Empty sheet indexes row 0", "planned", true]]);
  const n = next(facts(after));
  assert.equal(n.type, "start-task");
  assert.equal(n.type === "start-task" ? n.task.kind : null, "fix", "the merge waits for the fix of the blocking finding");
});
