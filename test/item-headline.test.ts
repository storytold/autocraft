// The headline (View.headline) is built from the state sentence's parts, never read back from its text. For every state, wait and
// question it is the sentence's first clause without parenthesised details. The public form (View.public), which the status
// comment, the merge check and Discord show, is built the same way and must not change with a count, a runner or what ends a wait.
import test from "node:test";
import assert from "node:assert/strict";
import type { ItemRow, Question, Wait } from "../src/item/contract.ts";
import type { Task } from "../src/task/contract.ts";
import { headline, publicLine, stateSaid, type Said } from "../src/item/line.ts";

const since = "2026-11-23T14:02:00.000Z";
const until = "2026-11-23T15:00:00.000Z";
const head = "abcdef1234567";
const item = { repo: "r", number: 2 };

const waits: [Wait, string][] = [
  [{ kind: "ci", ref: "head:x", since, detail: { head, running: 2, total: 9 } }, "Waiting for CI on abcdef1."],
  [{ kind: "ci", ref: "head:x", since, detail: { head, running: 0, total: 0 } }, "Waiting for CI on abcdef1 to report."],
  [{ kind: "ci", ref: "head:x", since, detail: { head, running: 0, total: 0, restart: true } }, "Waiting for CI on abcdef1 to report after AutoCraft restarted its runs."],
  [{ kind: "ci", ref: "head:x", since, detail: { head, running: 0, total: 0, build: true } }, "Waiting for AutoCraft's build and test of abcdef1."],
  [{ kind: "ci", ref: "head:x", since, detail: { head, running: 1, total: 3, reruns: 1 } }, "Waiting for CI on abcdef1."],
  [{ kind: "ci", ref: "batch:4", since, detail: { head, running: 2, total: 7, batch: 4 } }, "Waiting for CI on the merge car."],
  [{ kind: "ci", ref: "batch:4", since, detail: { head, running: 0, total: 0, batch: 4 } }, "Waiting for CI on the merge car to report."],
  [{ kind: "ci", ref: "batch:4", since, detail: { head, running: 0, total: 3, batch: 4, reruns: 1 } }, "Rerunning the failed CI of the merge car."],
  [{ kind: "ci", ref: "queue:r", since, detail: { head, running: 0, total: 0 } }, "Waiting in the landing queue for the next car."],
  [{ kind: "ci", ref: "queue:r", since, detail: { head, running: 0, total: 0, close: { kind: "quiet", until } } }, "Waiting in the landing queue for the next car."],
  [{ kind: "ci", ref: "queue:r", since, detail: { head, running: 0, total: 0, close: { kind: "value" } } }, "Waiting in the landing queue for the next car."],
  [{ kind: "ci", ref: "batch:4", since, detail: { head, running: 1, total: 3, batch: 4, car: { index: 2, of: 3, minutesLeft: 15 } } }, "Waiting for CI on car 2."],
  [{ kind: "ci", ref: "main:r", since, detail: { head, running: 0, total: 0, main: { checks: ["test (ubuntu-latest)", "lint"] } } }, "Waiting for test, lint to pass on the default branch."],
  [{ kind: "ci", ref: "main:r", since, detail: { head, running: 0, total: 0, main: { checks: [] } } }, "Waiting for the default branch's failing checks to pass."],
  [{ kind: "ci", ref: "head:x", since, detail: { head, running: 0, total: 0, refused: "Required status check is expected", required: ["test (macos)"] } }, "Waiting for CI on abcdef1 to report."],
  [{ kind: "ci", ref: "head:x", since, detail: { head, running: 0, total: 0, refused: "Required status checks are expected", required: ["a", "b"] } }, "Waiting for CI on abcdef1 to report."],
  [{ kind: "ci", ref: "head:x", since, detail: { head, running: 0, total: 0, refused: "base branch policy" } }, "Waiting for CI on abcdef1 to report."],
  ...(["offline", "quota-held", "login-refresh", "not-ready", "busy", "no-model", "manual-only"] as const).map((why): [Wait, string] => [{ kind: "runner", ref: "login:mira", since, detail: { task: "review", login: "mira", why, offlineSince: since } }, "Waiting for mira's Task Runner."]),
  [{ kind: "runner", ref: "repo:r", since, detail: { task: "fix", why: "not-opted-in" } }, "Waiting for a Task Runner opted in for r."],
  [{ kind: "runner", ref: "repo:r", since, detail: { task: "fix", why: "busy", login: null } }, "Waiting for a Task Runner opted in for r."],
  [{ kind: "runner", ref: "any", since, detail: { task: "fix", why: "not-opted-in" } }, "Waiting for a Task Runner that has opted in."],
  [{ kind: "pod", ref: "workspace:r", since, detail: { pool: "workspace" } }, "Waiting for a workspace pod for r."],
  [{ kind: "pod", ref: "workspace:r", since, detail: { pool: "workspace", unhealthy: "rust" } }, "Waiting for the workspace environment rust, whose health check fails."],
  ...([
    ["mergeable", "Waiting for GitHub to report whether the PR can merge."],
    ["rate-limit", "Waiting for GitHub's rate limit to reset."],
    ["log", "Waiting for GitHub to provide the CI log."],
    ["changes-requested", "A reviewer requested changes."],
    ["mirror", "Waiting for the mirror to catch up with GitHub."],
    ["ci-read", "Waiting for AutoCraft to read the checks at the head from GitHub."],
    ["deps", "Waiting for the mirror to read the dependency pins of the head from GitHub."],
  ] as const).map(([what, expected]): [Wait, string] => [{ kind: "github", ref: "budget:merge", since, detail: { what, reason: "computing" } }, expected]),
  [{ kind: "github", ref: "budget:merge", since, detail: { what: "budget" } }, "Waiting for GitHub's write limit to lift."],
  [{ kind: "github", ref: "budget:merge", since, detail: { what: "mirror", reason: "computing", until } }, "Waiting for the mirror to catch up with GitHub."],
  [{ kind: "github", ref: "budget:merge", since, detail: { what: "mirror", reason: "The diff at abcdef1 could not be read: GitHub 502; it is read again" } }, "Waiting for the mirror to catch up with GitHub."],
  [{ kind: "github", ref: "budget:merge", since, detail: { what: "mirror", reason: "The diff at abcdef1 could not be read: GitHub 502 (Bad Gateway); it is read again" } }, "Waiting for the mirror to catch up with GitHub."],
  [{ kind: "github", ref: "item:r#2", since, detail: { what: "ci-read", head, reason: "CI at abcdef1 is not read yet", until } }, "Waiting for AutoCraft to read the checks at abcdef1 from GitHub."],
  ...([
    ["merge", "GitHub refused the merge."],
    ["fork-runs", "GitHub refused to approve the fork's CI runs."],
    ["close", "GitHub refused to close the issue."],
    [undefined, "GitHub refused the request for this item."],
  ] as const).map(([subject, expected]): [Wait, string] => [{ kind: "github", ref: "item:r#2", since, detail: { what: "refused", reason: "a rule", subject } } as Wait, expected]),
  [{ kind: "github", ref: "item:up#3", since, detail: { what: "upstream", item: { repo: "up", number: 3 }, branch: "main", reason: "not yet" } }, "Waiting for the merge of up#3 to reach main."],
  [{ kind: "github", ref: "item:up#3", since, detail: { what: "upstream", item: { repo: "up", number: 3 } } }, "Waiting for GitHub to report on the upstream PR up#3."],
  ...(["push", "reply", "ready"] as const).map((what): [Wait, string] => [{ kind: "author", ref: "login:bo", since, detail: { what } }, "Waiting for bo."]),
  ...([
    ["implementation-pr", "Waiting for the implementation PR r#2."],
    ["blocker", "Blocked by r#2."],
    ["upstream-pr", "Waiting for the upstream PR r#2."],
    ["update-line", "Waiting for its turn in the update line behind r#2."],
  ] as const).map(([why, expected]): [Wait, string] => [{ kind: "item", ref: "r#2", since, detail: { item, why } }, expected]),
  [{ kind: "item", ref: "r#2", since, detail: { hidden: true, why: "upstream-pr" } }, "Waiting for the upstream PR a private repository's PR."],
  [{ kind: "access", ref: "login:bo", since, detail: { login: "bo", write: "merge" } }, "Waiting for bo to sign in so the merge runs as them."],
  [{ kind: "paused", ref: "limit:merge", since, until, detail: { by: "limit" } }, "Paused by the daily merge limit."],
  [{ kind: "paused", ref: "switch:*", since, detail: { by: "switch" } }, "Automatic work is switched off everywhere."],
  [{ kind: "paused", ref: "switch:r", since, detail: { by: "switch" } }, "Automatic work is switched off for r."],
  [{ kind: "paused", ref: "breaker:merge:r", since, detail: { by: "breaker" } }, "Merges of r are paused by a breaker."],
  [{ kind: "paused", ref: "breaker:fix", since, detail: { by: "breaker" } }, "The fix breaker is open."],
  [{ kind: "backoff", ref: "task:1", since, until, detail: { taskId: 1, infraFailures: 1 } }, "Retrying after a failure."],
  [{ kind: "backoff", ref: "task:1", since, until, detail: { taskId: 1, infraFailures: 1, layer: "runner" } }, "Retrying after a failure in the runner layer."],
  [{ kind: "backoff", ref: "merge:r#2", since, until, detail: { merge: "GitHub said try later" } }, "The merge is tried again at 11-23 15:00."],
  [{ kind: "infra", ref: "runner", since, detail: { layer: "runner", error: "3 infra failures at this head" } }, "Waiting for the runner layer."],
] as [Wait, string][];

const question = (kind: Question["kind"], cause: object): Question => ({
  id: 1, item, kind, cause, text: "The fix touches the parser (twice). Keep it?", recommendation: [{ word: "fix", parts: [1, 3] }, { word: "merge", fullReview: false }],
  options: [], taskId: null, askedAt: since, inbox: [], state: "open",
} as unknown as Question);
const questions: [Question, string][] = [
  [question("recommendation", { kind: "recommendation" }), "Recommends fix 1, 3, then merge: reply yes to run it, or say what to do instead."],
  [question("decision", { kind: "decision" }), "Needs a decision: The fix touches the parser. Keep it? Recommended: fix 1, 3, then merge."],
  [question("author-work", { kind: "author-work" }), "The author's new commits need a decision: The fix touches the parser. Keep it? Recommended: fix 1, 3, then merge."],
  [question("failed-twice", { kind: "failed-twice", task: "ci-fix" }), "The ci-fix step failed twice at this head: The fix touches the parser. Keep it? Recommended: fix 1, 3, then merge."],
  [question("cannot", { kind: "cannot", rule: "protected-file" }), "The fix needs a protected file only a person can change: The fix touches the parser. Keep it? Recommended: fix 1, 3, then merge."],
];

const task = (kind: Task["kind"], scope: string | null = null): Task => ({ kind, scope } as unknown as Task);
const tasks: [Task, string][] = [
  [task("review"), "Reviewing the PR."],
  [task("review", "delta"), "Reviewing the new commits."],
  [task("review", "final"), "Making the final check before the merge."],
  [task("review", "post-merge"), "Reviewing the merged change."],
  [task("review", "pre-merge"), "Reviewing the PR before the merge."],
  [task("review", "fix-check"), "Checking AutoCraft's fix-up."],
  [task("review", "issue"), "Reviewing the issue."],
  [task("fix"), "Fixing the planned parts."],
  [task("ci-fix"), "Fixing the failing checks."],
  [task("conflict"), "Resolving the conflict with the default branch."],
  [task("update"), "Updating the branch."],
  [task("implement"), "Implementing the issue."],
  [task("do", "push"), "Making the requested change."],
  [task("do", "read-only"), "Answering a question."],
];

const row = (r: Partial<ItemRow>): ItemRow => ({ state: "idle", goal: null, wait: null, parked: null, mergeStarted: null, ...r } as unknown as ItemRow);
const none = { question: null, task: null, runner: null };
const states: [Said, string][] = [
  [stateSaid(row({}), none), "Not started."],
  [stateSaid(row({ goal: "merge" }), none), "Done for now."],
  ...tasks.flatMap(([t, expected]): [Said, string][] => [
    [stateSaid(row({ state: "working" }), { ...none, task: t, runner: "mira" }), expected],
    [stateSaid(row({ state: "working" }), { ...none, task: t, runner: null }), expected],
  ]),
  [stateSaid(row({ state: "working" }), { ...none, task: task("fix"), runner: "mira", held: "Waiting for mira's Task Runner (login renews at 14:02 UTC)" }), "Waiting for mira's Task Runner."],
  [stateSaid(row({ state: "working" }), { ...none, task: task("fix"), runner: "mira", held: "Waiting in the model queue" }), "Waiting in the model queue."],
  [stateSaid(row({ state: "working", mergeStarted: { head, at: since } } as Partial<ItemRow>), none), "Merging at abcdef1."],
  [stateSaid(row({ state: "working" }), none), "Working."],
  [stateSaid(row({ state: "waiting" }), none), "Waiting."],
  ...waits.map(([wait, expected]): [Said, string] => [stateSaid(row({ state: "waiting", wait }), none), expected]),
  [stateSaid(row({ state: "asking" }), none), "Needs an answer."],
  ...questions.map(([q, expected]): [Said, string] => [stateSaid(row({ state: "asking" }), { ...none, question: q }), expected]),
  [stateSaid(row({ state: "parked", parked: { kind: "backlog", by: "ann", at: since } } as Partial<ItemRow>), none), "In the backlog."],
  [stateSaid(row({ state: "parked", parked: { kind: "hold", by: "ann", at: since } } as Partial<ItemRow>), none), "On hold."],
  [stateSaid(row({ state: "merged" }), none), "Merged."],
  [stateSaid(row({ state: "closed" }), none), "Closed."],
];

test("every state's headline is its sentence's first clause without the details in parentheses", () => {
  for (const [s, expected] of states) assert.equal(headline(s), expected, s.line);
});

test("nested parentheses in a reason or text are stripped whole from headlines", () => {
  const held = stateSaid(row({ state: "working" }), { ...none, task: task("fix"), runner: "mira", held: "Waiting for mira's Task Runner (GitHub 502 (Bad Gateway))" });
  assert.equal(headline(held), "Waiting for mira's Task Runner.");
  const decision = stateSaid(row({ state: "asking" }), {
    ...none,
    question: { ...question("decision", { kind: "decision" }), text: "The fix touches the parser (see note (v2)). Keep it?" },
  });
  assert.equal(headline(decision), "Needs a decision: The fix touches the parser. Keep it? Recommended: fix 1, 3, then merge.");
  const mainCi = stateSaid(row({ state: "waiting", wait: { kind: "ci", ref: "main:r", since, detail: { head, running: 0, total: 0, main: { sha: head, checks: ["test (ubuntu (24.04))", "lint"] } } } }), none);
  assert.equal(headline(mainCi), "Waiting for test, lint to pass on the default branch.");
});

test("a changing count, runner or time leaves the headline as it is", () => {
  const ci = (running: number) => headline(stateSaid(row({ state: "waiting", wait: { kind: "ci", ref: "batch:4", since, detail: { head, running, total: 7, batch: 4 } } }), none));
  assert.equal(ci(2), ci(5));
  const held = (time: string) => headline(stateSaid(row({ state: "working" }), { ...none, task: task("fix"), runner: "mira", held: `Waiting for mira's Task Runner (login renews at ${time} UTC)` }));
  assert.equal(held("14:02"), held("15:30"));
  const working = (runner: string | null) => headline(stateSaid(row({ state: "working" }), { ...none, task: task("implement"), runner }));
  assert.equal(working("mira"), working(null));
});

test("a changing count, runner or time leaves the public form as it is", () => {
  const ci = (running: number) => publicLine(stateSaid(row({ state: "waiting", wait: { kind: "ci", ref: "batch:4", since, detail: { head, running, total: 7, batch: 4 } } }), none));
  assert.equal(ci(2), ci(5));
  const held = (time: string) => publicLine(stateSaid(row({ state: "working" }), { ...none, task: task("fix"), runner: "mira", held: `Waiting for mira's Task Runner (login renews at ${time} UTC)` }));
  assert.equal(held("14:02"), held("15:30"));
  const claimed = (runner: string) => publicLine(stateSaid(row({ state: "working" }), { ...none, task: task("implement"), runner }));
  assert.equal(claimed("mira"), claimed("ann"));
  // A retry that only moves its time edits neither the status comment nor the merge check; the item page still shows the time.
  const retries: Record<string, (u: string) => Wait> = {
    car: (u) => ({ kind: "ci", ref: "batch:4", since, detail: { head, running: 0, total: 0, batch: 4, held: "GitHub refused the push", until: u, car: { index: 2, of: 3, minutesLeft: 15 } } } as Wait),
    merge: (u) => ({ kind: "backoff", ref: "item:r#2", since, until: u, detail: { merge: "GitHub said try later" } } as Wait),
    ci: (u) => ({ kind: "backoff", ref: "item:r#2", since, until: u, detail: { ci: "The build could not run" } } as Wait),
    changesRequestedProof: (u) => ({ kind: "github", ref: "item:r#2", since, detail: { what: "changes-requested", reviewer: "dana", takeoverAt: u, proof: true } } as Wait),
  };
  const genericBackoff = publicLine(stateSaid(row({ state: "waiting", wait: { kind: "backoff", ref: "task:1", since, until, detail: { taskId: 1, infraFailures: 1 } } as Wait }), none));
  const genericGithub = publicLine(stateSaid(row({ state: "waiting", wait: { kind: "github", ref: "rate-limit", since, detail: { what: "rate-limit" } } as Wait }), none));
  for (const [name, wait] of Object.entries(retries)) {
    const [before, after] = ["2026-11-23T15:00:00.000Z", "2026-11-23T15:10:00.000Z"].map((u) => stateSaid(row({ state: "waiting", wait: wait(u) }), none));
    assert.equal(publicLine(before!), publicLine(after!), name);
    assert.notEqual(headline(before!), headline(after!), name);
    assert.notEqual(publicLine(before!), wait("2026-11-23T15:00:00.000Z").kind === "github" ? genericGithub : genericBackoff, name);
  }
  const proofWait = stateSaid(row({ state: "waiting", wait: retries.changesRequestedProof!("2026-11-23T15:00:00.000Z") }), none);
  const plainChangesRequested = stateSaid(row({ state: "waiting", wait: { kind: "github", ref: "item:r#2", since, detail: { what: "changes-requested", reviewer: "dana" } } }), none);
  assert.equal(publicLine(proofWait), publicLine(plainChangesRequested));
});
