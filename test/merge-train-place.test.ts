// What becomes of an approved version that has its place in a merge car at whatever happens on its PR (src/item/riding.ts placeHolds),
// over the real item core, train, guard and writes and a fake GitHub. The table is the specification: a decision per kind of item
// event, each checked in a car whose CI runs, in one whose CI has not started, and at the landing of a green one.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { loadItemRow, openQuestion } from "../src/data/item/index.ts";
import { guardTaskPush, PLACE_HELD, type Live } from "../src/github/guard.ts";
import { addCarFix } from "../src/data/landing/index.ts";
import { loadTrain, savePrHeadFailures } from "../src/data/merge/index.ts";
import { saveGates } from "../src/data/mirror/index.ts";
import { insertRun, insertTask, moveTask, saveOutsideRead } from "../src/data/task/index.ts";
import { AUTO_RULE, type ItemEvent } from "../src/item/contract.ts";
import { forgetFactsCaches, installFactsDeps } from "../src/item/facts.ts";
import { recheckItem, reduceItem } from "../src/item/reduce.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import type { Car } from "../src/merge/train/types.ts";
import { forgetTold } from "../src/merge/train/pass.ts";
import type { TaskSpec } from "../src/task/contract.ts";
import { asJob } from "./budgets/budget.ts";
import { awaitLockfile, carWorld, headOf, lockfileDone, onePass, PASS_AT, TIP } from "./helpers/train-world.ts";
import { T0, type World } from "./world-db.ts";

afterEach(() => { installFactsDeps({}); forgetFactsCaches(); forgetTold(); });

const PR = { repo: "app", number: 1 };
const HEAD = headOf(1), NEW = "f".repeat(40), REPINNED = "9".repeat(40);
const at = (min: number): string => new Date(PASS_AT.getTime() + min * 60_000).toISOString();
const row = async (w: World) => (await loadItemRow(w.db, PR))!;

type Kind = ItemEvent["kind"];
/** `stays`: the version keeps its place, and lands. `alone`: whether it does in the queue in no car, when that differs. `head`: PR 1's head on GitHub since. */
type Case = { what: string; stays: boolean; alone?: false; act: (w: World) => Promise<unknown>; head?: string };

const send = (w: World, event: object, min = 1) => reduceItem(w.db, { item: PR, at: at(min), ...event } as ItemEvent);
const says = (...commands: object[]) => (w: World) => send(w, { kind: "command", key: "comment:1", by: { login: "maint", at: at(1), via: "github" }, commands, text: "x" });
const sql = (w: World, text: string, ...args: (string | number | null)[]) => w.db.prepare(text).run(...args);
const merge = { word: "merge", fullReview: false };
const event = (what: string, e: object, stays = true): Case => ({ what, stays, act: (w) => send(w, e) });
const told = (what: string, e: object, stays: boolean): Case => event(what, { kind: "merge-event", event: { item: PR, head: HEAD, ...e } }, stays);

const FINDING = { id: "T1", kind: "thread" as const, login: "coderabbitai", access: "app" as const, url: null, at: at(0), file: "src/a.rs", line: 3 };
const part = (state: string, more: object = {}) => ({ n: 1, title: "Leaks the token", detail: "x", source: "review", blocking: true, severity: "high", file: "a.rs", line: 1, state, ...more });
const parts = (w: World, ...ps: object[]) => sql(w, "UPDATE item_state SET parts = ? WHERE number = 1", JSON.stringify(ps));

async function moved(w: World, own: boolean): Promise<void> {
  await sql(w, "UPDATE items SET head_oid = ? WHERE repo = 'app' AND number = 1", NEW);
  await sql(w, "UPDATE pr_checks SET head_oid = ? WHERE repo = 'app' AND number = 1", NEW);
  await send(w, { kind: "head-moved", head: NEW, own, pusher: null });
}

/** A task of AutoCraft's on `item` that a runner took. */
async function running(w: World, kind: TaskSpec["kind"], scope: string | null = null, trigger: object = {}, item = PR): Promise<{ taskId: number; runId: number }> {
  const task = await insertTask(w.db, { item, kind, scope, pushes: kind !== "review" && scope !== "read-only", instruction: null, trigger, requestedBy: null, headAtStart: headOf(item.number) } as TaskSpec, at(0));
  await sql(w, "UPDATE tasks SET state = 'running' WHERE id = ?", task.id);
  const run = await insertRun(w.db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: at(0) });
  await send(w, { kind: "run-claimed", item, taskId: task.id, runId: run.id, runner: "maint" }, 0);
  return { taskId: task.id, runId: run.id };
}
const runs = (what: string, kind: TaskSpec["kind"], scope: string | null = null, trigger: object = {}): Case => ({ what, stays: true, act: (w) => running(w, kind, scope, trigger) });

async function ownCi(w: World, overall: string, checks: object[]): Promise<void> {
  await sql(w, "UPDATE pr_checks SET overall = ?, checks = ? WHERE repo = 'app' AND number = 1", overall, JSON.stringify(checks));
  await savePrHeadFailures(w.db, { repo: "app", headSha: HEAD, state: "read", keys: { test: { steps: [], tests: ["parses_flag"], summary: null, bad: null, runId: null, run: null } }, reason: null, readAt: at(0) });
  await send(w, { kind: "checks-changed", head: HEAD });
}
const byRule = (w: World) => sql(w, "UPDATE item_state SET approved_by = ?, started_by = ? WHERE number = 1", AUTO_RULE, AUTO_RULE);

/** The answer to the question whether to merge with a regression a review found. */
const answers = (...commands: object[]) => async (w: World): Promise<void> => {
  await regression(w);
  const question = (await openQuestion(w.db, PR))!;
  await send(w, { kind: "answer", by: { login: "maint", at: at(2), via: "github" }, questionId: question.id, text: "x", commands }, 2);
};
async function regression(w: World): Promise<void> {
  await parts(w, part("listed", { stop: "regression", class: "regression" }));
  await recheckItem(w.db, PR, at(1), "recheck");
  assert.equal((await row(w)).state, "asking");
}

const TABLE: Record<Kind, Case[]> = {
  opened: [event("the PR is seen again", { kind: "opened", itemKind: "pr" })],
  "head-moved": [
    { what: "the author pushes", stays: true, alone: false, head: NEW, act: (w) => moved(w, false) },
    { what: "AutoCraft's own fix is pushed", stays: true, alone: false, head: NEW, act: (w) => moved(w, true) },
    { what: "the author pushes, and then a review finds a part that stops the automatic rule", stays: false, head: NEW, act: async (w) => { await byRule(w); await moved(w, false); await parts(w, part("listed", { stop: "regression", class: "regression" })); await recheckItem(w.db, PR, at(1), "recheck"); } },
  ],
  "checks-changed": [
    { what: "the PR's own CI turns red", stays: true, alone: false, act: (w) => ownCi(w, "failure", [{ name: "test", state: "failure" }]) },
    { what: "the PR's own CI runs again", stays: true, act: (w) => ownCi(w, "pending", [{ name: "test", state: "pending" }]) },
    { what: "the PR's checks are not read", stays: true, act: async (w) => { await sql(w, "DELETE FROM pr_checks WHERE number = 1"); await send(w, { kind: "checks-changed", head: HEAD }); } },
  ],
  "files-read": [event("its files are read", { kind: "files-read", head: HEAD })],
  "outside-read": [{ what: "another reviewer's finding is read", stays: true, act: async (w) => { await saveOutsideRead(w.db, PR, HEAD, [FINDING], at(1)); await send(w, { kind: "outside-read", head: HEAD, readAt: at(1) }); } }],
  "outside-listed": [event("a fix-up lists findings", { kind: "outside-listed", taskId: 1, n: 3 })],
  "outside-fix": [event("a fix-up of the version before has a change", { kind: "outside-fix", taskId: 1 })],
  "draft-changed": [{ what: "it becomes a draft", stays: false, act: async (w) => { for (const t of ["items", "pr_checks"]) await sql(w, `UPDATE ${t} SET is_draft = 1 WHERE repo = 'app' AND number = 1`); await send(w, { kind: "draft-changed", draft: true }); } }],
  "base-changed": [{ what: "its base changes", stays: false, act: async (w) => { await sql(w, "UPDATE items SET base_ref = 'dev' WHERE number = 1"); await send(w, { kind: "base-changed", base: "dev" }); } }],
  "mergeable-changed": [{ what: "GitHub says it conflicts", stays: true, alone: false, act: async (w) => { await sql(w, "UPDATE pr_checks SET mergeable = 'CONFLICTING' WHERE number = 1"); await send(w, { kind: "mergeable-changed", mergeable: "conflicting" }); } }],
  comment: [event("someone comments", { kind: "comment", author: "maint", commentId: "c1" })],
  "review-submitted": [
    { what: "a writer requests changes", stays: false, act: async (w) => {
      await saveGates(w.db, [{ repo: "app", number: 1, blocked: 1, by_login: "boss", reviews: JSON.stringify([{ login: "boss", state: "CHANGES_REQUESTED", at: at(1), id: "R1" }]), read_at: at(1) }]);
      await send(w, { kind: "review-submitted", reviewer: "boss", state: "CHANGES_REQUESTED" });
    } },
    event("a review comments", { kind: "review-submitted", reviewer: "boss", state: "COMMENTED" }),
  ],
  merged: [],
  closed: [{ what: "it is closed", stays: false, act: async (w) => { await sql(w, "UPDATE items SET state = 'CLOSED' WHERE number = 1"); await send(w, { kind: "closed", by: "maint" }); } }],
  reopened: [event("it is reopened, which starts anew", { kind: "reopened" }, false)],
  command: [
    { what: "merge again", stays: true, act: says(merge) },
    { what: "merge again on the automatic rule's approval, with a finding listed", stays: true, act: async (w) => { await byRule(w); await parts(w, part("listed")); await says(merge)(w); } },
    { what: "fix-up and merge", stays: true, act: async (w) => { await parts(w, part("listed")); await says({ word: "fix", parts: null }, merge)(w); } },
    { what: "review", stays: true, act: says({ word: "review" }) },
    { what: "review and merge", stays: true, act: says({ word: "merge", fullReview: true }) },
    { what: "a question", stays: true, act: says({ word: "do", form: "read-only", instructions: "why?" }) },
    { what: "weight", stays: true, act: says({ word: "weight", weight: 90 }) },
    { what: "fix 1", stays: false, act: async (w) => { await parts(w, part("listed")); await says({ word: "fix", parts: [1] })(w); } },
    { what: "fix-up", stays: false, act: async (w) => { await parts(w, part("listed")); await says({ word: "fix", parts: null })(w); } },
    { what: "update", stays: false, act: says({ word: "update" }) },
    { what: "an instruction to change", stays: false, act: says({ word: "do", form: "push", instructions: "rename the flag" }) },
    { what: "an instruction to change, with a merge", stays: false, act: says({ word: "do", form: "push", instructions: "rename the flag" }, merge) },
    { what: "ask author", stays: false, act: says({ word: "ask-author" }) },
    { what: "hold", stays: false, act: says({ word: "hold" }) },
    { what: "backlog", stays: false, act: says({ word: "backlog" }) },
    { what: "release", stays: false, act: says({ word: "release" }) },
    { what: "close", stays: false, act: says({ word: "close" }) },
    { what: "after an open item", stays: false, act: says({ word: "after", on: [{ repo: "app", number: 2 }] }) },
  ],
  answer: [
    event("an answer to a question that is not open", { kind: "answer", by: { login: "maint", at: at(1), via: "github" }, questionId: 999, text: "yes", commands: [{ word: "yes" }] }),
    { what: "an answer that merges as it is", stays: true, act: answers(merge) },
    { what: "an answer that asks for the fix", stays: false, act: answers({ word: "fix", parts: [1] }) },
  ],
  message: [event("a message to read", { kind: "message", by: { login: "maint", at: at(1), via: "github" }, text: "hm" })],
  reply: [event("AutoCraft replies", { kind: "reply", to: "comment:1", text: "ok" })],
  note: [event("a note to someone", { kind: "note", by: { login: "maint", at: at(1), via: "github" }, text: "see this", to: ["boss"] })],
  proposal: [event("a reading is proposed", { kind: "proposal", by: { login: "maint", at: at(1), via: "github" }, text: "hm", recommendation: [{ word: "hold" }], line: "Hold it?" })],
  withdraw: [event("a message is withdrawn", { kind: "withdraw", by: { login: "maint", at: at(1), via: "github" }, said: "comment:0", from: "maint" })],
  "auto-eligible": [event("the automatic rule offers it", { kind: "auto-eligible" })],
  "auto-review": [event("the automatic review skips it", { kind: "auto-review", skipped: "author" })],
  "links-changed": [event("a linked item changes", { kind: "links-changed", from: { repo: "app", number: 2 } })],
  "permissions-granted": [event("the app gains permissions", { kind: "permissions-granted", owner: "o" })],
  carried: [],
  "carry-ended": [event("an earlier carry ends", { kind: "carry-ended", head: HEAD, since: T0, why: "refused" })],
  "carry-back": [],
  "run-claimed": [
    runs("a fix-up runs", "fix", null, { parts: [1] }), runs("a fix-up of outside findings runs", "fix", null, { parts: [], outsideOnly: true }), runs("a review runs", "review", "full"),
    runs("a CI fix runs", "ci-fix"), runs("an autorepin runs", "do", "push", { preset: "autorepin" }), runs("a takeover runs", "do", "push", { preset: "takeover" }), runs("a question is answered", "do", "read-only"),
  ],
  "run-ended": [
    { what: "a review ends with a blocker planned", stays: true, act: async (w) => { await parts(w, part("planned")); await recheckItem(w.db, PR, at(1), "recheck"); } },
    { what: "a review leaves a regression to a person", stays: true, act: regression },
    { what: "a review finds a part that stops the automatic rule", stays: false, act: async (w) => { await byRule(w); await regression(w); } },
  ],
  "run-lost": [{ what: "a run is lost", stays: true, act: async (w) => { const r = await running(w, "review", "full"); await send(w, { kind: "run-lost", ...r, layer: "runner", error: "gone" }); } }],
  "task-stranded": [{ what: "a task is stranded", stays: true, act: async (w) => { const r = await running(w, "review", "full"); await send(w, { kind: "task-stranded", ...r }); } }],
  "merge-event": [
    told("a landing fails for a reason that passes", { kind: "refused", reason: "HTTP 502", canClear: true, batch: 1 }, true),
    told("a rule only a person can clear refuses the landing", { kind: "refused", reason: "a review is required", canClear: false, batch: 1 }, false),
    told("the train finds that it does not merge", { kind: "needs-resolution", base: "e".repeat(40) }, false),
  ],
  "effect-failed": [event("a write fails", { kind: "effect-failed", effectId: 1, effect: "comment", error: "x" })],
  sweep: [
    event("the sweep", { kind: "sweep" }),
    { what: "reads that failed: reviews, the approver's access, pins", stays: true, act: async (w) => {
      await sql(w, "INSERT INTO review_gates (repo, number, failures, failed_at, approver_failures, approver_failed_at) VALUES ('app', 1, 3, ?, 3, ?) ON CONFLICT (repo, number) DO UPDATE SET failures = 3, failed_at = excluded.failed_at", at(0), at(0));
      await send(w, { kind: "sweep" });
    } },
    { what: "the automatic rule's content check is not read", stays: true, act: async (w) => { await byRule(w); forgetFactsCaches(); installFactsDeps({ sensitive: async () => ({ diffError: "HTTP 502" }) }); await send(w, { kind: "sweep" }); } },
    { what: "the automatic rule's content check finds something", stays: false, act: async (w) => { await byRule(w); forgetFactsCaches(); installFactsDeps({ sensitive: async () => ["changes the README"] }); await recheckItem(w.db, PR, at(1), "recheck"); } },
    { what: "the approver lost write access", stays: false, act: async (w) => { await sql(w, "UPDATE repo_permissions SET permission = 'read' WHERE login = 'maint'"); await send(w, { kind: "sweep" }); } },
  ],
  migrated: [event("the row is migrated", { kind: "migrated" })],
};
/** Kinds with no row above: a merge by hand is the car's to keep (by-hand.ts), and a carry is of a PR that has no work of its own. */
const ELSEWHERE: readonly Kind[] = ["merged", "carried", "carry-back"];

async function pass(w: World, green: boolean, head: string | undefined): Promise<{ events: MergeEvent[]; writes: string[] }> {
  const events: MergeEvent[] = [];
  const { calls } = await asJob(w.db, () => onePass(w.db, {
    green, heads: new Map([[1, head ?? HEAD]]), ...(process.env.LOG ? { log: console.log } : {}),
    apply: async (e) => { events.push(e); await reduceItem(w.db, { item: e.item, at: at(5), kind: "merge-event", event: e }); },
  }));
  return { events, writes: calls.writes };
}

const PHASES: Record<string, (w: World, c: Case) => Promise<{ kept: boolean; events: MergeEvent[] }>> = {
  "a car whose CI runs": async (w, c) => {
    await c.act(w);
    const { events } = await pass(w, false, c.head);
    const cars = (await loadTrain(w.db, "app")).cars;
    return { kept: cars.length === 1 && cars[0]!.id === 1 && cars[0]!.members.some((m) => m.number === 1 && m.head === HEAD), events };
  },
  "a car whose CI has not started": async (w, c) => {
    await awaitLockfile(w.db);
    await c.act(w);
    await lockfileDone(w.db, REPINNED);
    const { events, writes } = await pass(w, false, c.head);
    return { kept: writes.some((x) => x.startsWith(`push ${REPINNED}:`)), events };
  },
  "the landing of a green car": async (w, c) => {
    await c.act(w);
    const { events, writes } = await pass(w, true, c.head);
    return { kept: writes.some((x) => x.startsWith(`push ${TIP}:`)), events };
  },
};

for (const [kind, cases] of Object.entries(TABLE)) for (const c of cases) {
  test(`${kind}: ${c.what}: the approved version ${c.stays ? "stays" : "leaves"}`, async () => {
    for (const [phase, run] of Object.entries(PHASES)) {
      const w = await carWorld(2);
      const { kept, events } = await run(w, c);
      assert.equal(kept, c.stays, phase);
      assert.deepEqual(events.filter((e) => e.kind === "left-car" && !e.landed).map((e) => e.item.number), c.stays ? [] : [1], phase);
      await w.db.close();
      installFactsDeps({});
      forgetFactsCaches();
      forgetTold();
    }
  });
}

/** The place of PR 1 in the queue, and AutoCraft's own pushing tasks on it that wait for a runner. */
const placeOf = async (w: World) => ({
  queued: (await row(w)).mergeQueued?.head === HEAD,
  pushes: (await w.rows("SELECT id FROM tasks WHERE number = 1 AND state = 'queued' AND pushes = 1 AND requested_by IS NULL")).length,
});

test("in the queue in no car the same decisions hold, and AutoCraft starts no push of its own", async () => {
  for (const [kind, cases] of Object.entries(TABLE)) for (const c of cases) {
    const w = await carWorld(2);
    await sql(w, "UPDATE merge_batches SET state = 'superseded' WHERE repo = 'app'");
    await c.act(w);
    const stays = c.stays && c.alone !== false, place = await placeOf(w);
    assert.equal(place.queued, stays, `${kind}: ${c.what}`);
    if (stays) assert.equal(place.pushes, 0, `${kind}: ${c.what}`);
    await w.db.close();
    installFactsDeps({});
    forgetFactsCaches();
    forgetTold();
  }
});

test("AutoCraft's own push waits while the approved head is in no car, in one that keeps no version after a push, or landing; a person's does not", async () => {
  const open: Live = async () => ({ state: "OPEN", head: HEAD, draft: false, mergeable: "MERGEABLE" });
  const cases: [string, string, boolean][] = [
    ["no car", "UPDATE merge_batches SET state = 'superseded'", true],
    ["a car of one that has not started", `UPDATE merge_batches SET state = 'checking', commit_sha = '${HEAD}'`, true],
    ["a car whose CI runs", "UPDATE merge_batches SET state = 'open'", false],
    ["the landing", `UPDATE item_state SET merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL, state = 'working', wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL, merge_started_head = '${HEAD}', merge_started_at = '${T0}', merge_started_call = '{"by":"batch","batch":1}' WHERE number = 1`, true],
  ];
  for (const [what, set, waits] of cases) {
    const w = await carWorld(2);
    await sql(w, set);
    const { taskId } = await running(w, "fix", null, { parts: [1] }).catch(() => ({ taskId: 0 }));
    const g = await guardTaskPush(w.db, PR, taskId, HEAD, open);
    assert.equal("refused" in g && g.code === PLACE_HELD, waits, what);
    if (what !== "the landing") {
      await sql(w, "UPDATE tasks SET requested_by = ? WHERE id = ?", JSON.stringify({ login: "maint", at: T0, via: "github" }), taskId);
      assert.ok(!("refused" in await guardTaskPush(w.db, PR, taskId, HEAD, open)), what);
      assert.ok(!("refused" in await guardTaskPush(w.db, PR, taskId, HEAD, open, { ownBranch: true })), what);
    }
    await w.db.close();
  }
});

test("a push to a PR whose car holds a resolution of its conflict leaves the approved version landing, and that work is reviewed after it", async () => {
  for (const own of [true, false]) {
    const w = await carWorld(2);
    await sql(w, "UPDATE merge_batch_prs SET resolved = 1 WHERE number = 1");
    await moved(w, own);
    assert.equal((await row(w)).mergeRiding?.head, HEAD);
    const { writes } = await pass(w, true, NEW);
    assert.ok(writes.some((x) => x.startsWith(`push ${TIP}:`)));
    assert.equal((await row(w)).mergeLanded?.head, HEAD);
    assert.equal((await w.rows("SELECT id FROM tasks WHERE number = 1 AND scope = 'post-merge'")).length, 1);
    await w.db.close();
  }
});

test("a PR GitHub shows as a draft at the landing leaves its car and the queue, at the approved head and after a push", async () => {
  for (const head of [HEAD, NEW]) {
    const w = await carWorld(2);
    if (head === NEW) await moved(w, false);
    const events: MergeEvent[] = [];
    const { calls } = await asJob(w.db, () => onePass(w.db, {
      green: true, heads: new Map([[1, head]]), drafts: new Set([1]),
      apply: async (e) => { events.push(e); await reduceItem(w.db, { item: e.item, at: at(5), kind: "merge-event", event: e }); },
    }));
    assert.ok(!calls.writes.some((x) => x.startsWith(`push ${TIP}:`)), head);
    assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [1], head);
    await recheckItem(w.db, PR, at(6), "recheck");
    const { mergeQueued, mergeRiding } = await row(w);
    assert.deepEqual([mergeQueued ?? null, mergeRiding ?? null], [null, null], head);
    await w.db.close();
  }
});

/** A pass over a car whose CI is red, after its rerun, with a failure no log names a PR for. */
async function redPass(w: World): Promise<{ events: MergeEvent[]; cars: Car[] }> {
  const events: MergeEvent[] = [];
  await asJob(w.db, () => onePass(w.db, {
    green: false, red: true, ...(process.env.LOG ? { log: console.log } : {}),
    apply: async (e) => { events.push(e); await reduceItem(w.db, { item: e.item, at: at(5), kind: "merge-event", event: e }); },
  }));
  return { events, cars: (await loadTrain(w.db, "app")).cars };
}

test("a red car's triage starts at once beside whatever its last PR has: an open question and a review go on, a fix of AutoCraft's gives way, and the car is rebuilt with the triage's fix", async () => {
  const LAST = { repo: "app", number: 2 };
  const cases: [string, (w: World) => Promise<unknown>, "starts" | "none"][] = [
    ["a finding, a question and a review", async (w) => {
      await sql(w, "UPDATE item_state SET parts = ? WHERE number = 2", JSON.stringify([part("listed", { stop: "regression", class: "regression" })]));
      await saveOutsideRead(w.db, LAST, headOf(2), [FINDING], at(1));
      await recheckItem(w.db, LAST, at(1), "recheck");
      assert.ok(await openQuestion(w.db, LAST));
      await running(w, "review", "pre-merge", {}, LAST);
    }, "starts"],
    ["a fix of AutoCraft's", (w) => running(w, "fix", null, { parts: [1] }, LAST), "starts"],
    ["a session a person started", async (w) => {
      const { taskId } = await running(w, "do", "push", {}, LAST);
      await sql(w, "UPDATE tasks SET requested_by = 'maint', requested_via = 'github' WHERE id = ?", taskId);
    }, "none"],
  ];
  for (const [what, act, triage] of cases) {
    const w = await carWorld(2);
    await sql(w, "UPDATE merge_batches SET ci_reruns = 1");
    await act(w);
    const asked = await openQuestion(w.db, LAST);
    const live = (await w.rows("SELECT id FROM tasks WHERE state IN ('queued', 'running')")).map((t) => Number(t.id));
    const { events, cars } = await redPass(w);
    const fix = (await w.rows("SELECT id, state FROM tasks WHERE kind = 'ci-fix'"))[0];
    assert.equal(fix !== undefined, triage === "starts", what);
    assert.equal((await loadItemRow(w.db, LAST))!.mergeQueued?.head, headOf(2), `${what}: it keeps its place`);
    assert.ok(!events.some((e) => e.kind === "left-car" && e.item.number === 2 && triage === "starts"), what);
    const states = new Map((await w.rows("SELECT id, kind, state FROM tasks")).map((t) => [Number(t.id), `${t.kind} ${t.state}`]));
    assert.deepEqual(live.map((id) => states.get(id)), what === "a fix of AutoCraft's" ? ["fix cancelled"] : triage === "none" ? ["do running"] : ["review running"], what);
    if (triage === "none") {
      assert.ok(cars.every((c) => c.id !== 1), `${what}: the car is decided in the same pass, with no triage`);
    } else {
      assert.deepEqual(cars.map((c) => [c.id, c.fixTask]), [[1, Number(fix!.id)]], `${what}: the car waits in its place`);
      assert.equal((await openQuestion(w.db, LAST))?.id, asked?.id, `${what}: the question stays open`);
      await addCarFix(w.db, "app", { number: 2, head: headOf(2), base: "b".repeat(40), tip: TIP, commit: "f1".padEnd(40, "0"), jobs: ["test"], remote: null, branch: null, car: 1, at: at(6), taskId: Number(fix!.id) });
      await moveTask(w.db, Number(fix!.id), ["queued", "running"], { state: "done", at: at(6), outcome: "pushed", result: { summary: "fixed", carFix: { commit: "f1".padEnd(40, "0"), tip: TIP } } });
      await recheckItem(w.db, LAST, at(6), "recheck");
      assert.equal((await openQuestion(w.db, LAST))?.id, asked?.id, `${what}: and after the triage`);
      const after = await redPass(w);
      assert.deepEqual(after.cars.map((c) => [c.parentId, c.members.map((m) => m.number)]), [[1, [1, 2]]], `${what}: the car is rebuilt with the fixed PR`);
      assert.match(String((await w.rows("SELECT summary FROM merge_batches WHERE id = 1"))[0]!.summary), /is in, and the car is rebuilt with it/);
    }
    await w.db.close();
    installFactsDeps({});
    forgetFactsCaches();
    forgetTold();
  }
});

test("a push during a landing that is refused, while a question is open, leaves the approved version its place", async () => {
  const w = await carWorld(2);
  await regression(w);
  const tell = (min: number, e: object) => send(w, { kind: "merge-event", event: { item: PR, head: HEAD, ...e } }, min);
  await tell(2, { kind: "merge-started", call: { by: "batch", batch: 1 } });
  await moved(w, false);
  await tell(4, { kind: "refused", reason: "HTTP 502", canClear: true, batch: 1 });
  assert.equal((await row(w)).mergeRiding?.head, HEAD);
  assert.ok((await pass(w, true, NEW)).writes.some((x) => x.startsWith(`push ${TIP}:`)));
  await w.db.close();
});

test("a place that comes back after a merge pause wakes the pass, also while other work decides", async () => {
  const w = await carWorld(2);
  await regression(w);
  await sql(w, "UPDATE item_state SET merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL, merge_paused = ? WHERE number = 1", JSON.stringify({ head: HEAD, at: T0 }));
  await sql(w, "DELETE FROM effects");
  await recheckItem(w.db, PR, at(3), "recheck");
  assert.equal((await placeOf(w)).queued, true);
  assert.equal((await w.rows("SELECT id FROM effects WHERE kind = 'request-merge'")).length, 1);
  await w.db.close();
});

test("every kind of item event has a decision", () => {
  const source = readFileSync(new URL("../src/item/contract.ts", import.meta.url), "utf8");
  const type = source.slice(source.indexOf("export type ItemEvent ="), source.indexOf("export type RecheckEvent ="));
  const named = [...type.matchAll(/^ {2}\| (\w+Event)$/gm)].map((m) => new RegExp(`export type ${m[1]} = \\{ kind: "([\\w-]+)"`).exec(source)![1]!);
  const kinds = [...type.matchAll(/^ {2}\| \{ kind: "([\w-]+)"/gm)].map((m) => m[1]!);
  const decided = Object.entries(TABLE).filter(([k, c]) => c.length || ELSEWHERE.includes(k as Kind)).map(([k]) => k);
  assert.deepEqual([...new Set([...kinds, ...named])].sort(), decided.sort());
});
