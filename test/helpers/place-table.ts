// PRs whose approved version has its place in the merge train, and what happens on them: the table of test/merge-train-place*.test.ts,
// a decision per kind of item event, and the steps it is made of. A step is of one PR, so one world holds a PR per case.
import assert from "node:assert/strict";
import type { SensitiveRead } from "../../src/core/sensitive-read.ts";
import { savePermissions } from "../../src/data/access/index.ts";
import { loadItemRow, openQuestion, saveSensitive } from "../../src/data/item/index.ts";
import { loadTrain, savePrHeadFailures } from "../../src/data/merge/index.ts";
import { saveGates } from "../../src/data/mirror/index.ts";
import { endRun, insertRun, insertTask, saveOutsideRead } from "../../src/data/task/index.ts";
import { AUTO_RULE, type ItemEvent, type ItemKey, type ItemRow } from "../../src/item/contract.ts";
import { forgetFactsCaches, installFactsDeps } from "../../src/item/facts.ts";
import { recheckItem, reduceItem } from "../../src/item/reduce.ts";
import type { MergeEvent } from "../../src/merge/train/events.ts";
import { forgetTold } from "../../src/merge/train/pass.ts";
import type { TaskSpec } from "../../src/task/contract.ts";
import { asJob } from "../budgets/budget.ts";
import { T0, type World } from "../world-db.ts";
import { awaitLockfile, carWorld, headOf, lockfileDone, onePass, PASS_AT, TIP } from "./train-world.ts";

/** A PR of a place world: `head`, the head it was approved and queued at. */
export type Pr = { w: World; item: ItemKey; head: string };
/** An open PR that every place world has beside those of its cases. */
export const OTHER: ItemKey = { repo: "app", number: 1 };
/** PR `n`'s head after a push. */
export const newOf = (n: number): string => `${n}`.padEnd(40, "f");
export const at = (min: number): string => new Date(PASS_AT.getTime() + min * 60_000).toISOString();
export const row = async (c: Pr): Promise<ItemRow> => (await loadItemRow(c.w.db, c.item))!;

/** What GitHub says of the content of each PR whose step set it; nothing sensitive for any other. */
const content = new Map<number, Awaited<ReturnType<SensitiveRead>>>();

/** A world of OTHER and `n` PRs after it, all queued, in `cars` stacked cars. */
export async function placeWorld(n: number, cars = 1): Promise<{ w: World; prs: Pr[] }> {
  forget();
  const w = await carWorld(n + 1, cars);
  // Every push is on top of the head before it.
  installFactsDeps({ sensitive: async (_repo, number) => content.get(number) ?? [], startsUnder: async (_repo, _number, _head, starts) => new Set(starts) });
  return { w, prs: Array.from({ length: n }, (_, i) => ({ w, item: { repo: "app", number: i + 2 }, head: headOf(i + 2) })) };
}

/** Drops what this process keeps of a world. */
export function forget(): void {
  content.clear();
  installFactsDeps({});
  forgetFactsCaches();
  forgetTold();
}

/** A pass over the train; `moved`: the PRs pushed to since; `drafts`: those only GitHub shows as drafts. Its events go to the items. */
export async function pass(w: World, o: { green: boolean; red?: boolean; moved?: readonly Pr[]; drafts?: readonly Pr[] }): Promise<{ events: MergeEvent[]; writes: string[] }> {
  const events: MergeEvent[] = [];
  const { calls } = await asJob(w.db, () => onePass(w.db, {
    green: o.green, ...(o.red ? { red: true } : {}), heads: new Map((o.moved ?? []).map((c) => [c.item.number, newOf(c.item.number)])), drafts: new Set((o.drafts ?? []).map((c) => c.item.number)), ...(process.env.LOG ? { log: console.log } : {}),
    apply: async (e) => { events.push(e); await reduceItem(w.db, { item: e.item, at: at(5), kind: "merge-event", event: e }); },
  }));
  return { events, writes: calls.writes };
}

type Kind = ItemEvent["kind"];
/**
 * `stays`: the version keeps its place, and lands. `alone`: what becomes of one that stays, in the queue in no car, when that differs:
 * it leaves, or keeps its place and joins no car yet. `moves`: the PR's head on GitHub is newOf since. `flow`: the case stands for an
 * outcome of placeHolds, and is also tested alone in a car.
 */
export type Case = { what: string; stays: boolean; alone?: "leaves" | "held"; moves?: true; flow?: true; act: (c: Pr) => Promise<unknown> };

export const send = (c: Pr, event: object, min = 1) => reduceItem(c.w.db, { item: c.item, at: at(min), ...event } as ItemEvent);
const says = (...commands: object[]) => (c: Pr) => send(c, { kind: "command", key: "comment:1", by: { login: "maint", at: at(1), via: "github" }, commands, text: "x" });
export const sql = (w: World, text: string, ...args: (string | number | null)[]) => w.db.prepare(text).run(...args);
/** Sets columns of the PR's row in `table`. */
const set = (c: Pr, table: string, what: string, ...args: (string | number | null)[]) => sql(c.w, `UPDATE ${table} SET ${what} WHERE repo = 'app' AND number = ?`, ...args, c.item.number);
const merge = { word: "merge", fullReview: false };
const event = (what: string, e: object | ((c: Pr) => object), stays = true, flow = false): Case => ({ what, stays, ...(flow ? { flow } : {}), act: (c) => send(c, typeof e === "function" ? e(c) : e) });
const told = (what: string, e: object, stays: boolean, flow = false): Case => event(what, (c) => ({ kind: "merge-event", event: { item: c.item, head: c.head, ...e } }), stays, flow);

export const FINDING = { id: "T1", kind: "thread" as const, login: "coderabbitai", access: "app" as const, url: null, at: at(0), file: "src/a.rs", line: 3 };
export const part = (state: string, more: object = {}) => ({ n: 1, title: "Leaks the token", detail: "x", source: "review", blocking: true, severity: "high", file: "a.rs", line: 1, state, ...more });
export const parts = (c: Pr, ...ps: object[]) => set(c, "item_state", "parts = ?", JSON.stringify(ps));

export async function moved(c: Pr, own: boolean): Promise<void> {
  const head = newOf(c.item.number);
  await set(c, "items", "head_oid = ?", head);
  await set(c, "pr_checks", "head_oid = ?", head);
  await send(c, { kind: "head-moved", head, own, pusher: null });
}

/** A task of AutoCraft's on the PR at `head` that a runner took. */
export async function running(c: Pr, kind: TaskSpec["kind"], scope: string | null = null, trigger: object = {}, head = c.head): Promise<{ taskId: number; runId: number }> {
  const { w, item } = c;
  const task = await insertTask(w.db, { item, kind, scope, pushes: kind !== "review" && scope !== "read-only", instruction: null, trigger, requestedBy: null, headAtStart: head } as TaskSpec, at(0));
  await sql(w, "UPDATE tasks SET state = 'running' WHERE id = ?", task.id);
  const run = await insertRun(w.db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: at(0) });
  await send(c, { kind: "run-claimed", taskId: task.id, runId: run.id, runner: "maint" }, 0);
  return { taskId: task.id, runId: run.id };
}
/** Review `r` ends with a part that stops the automatic rule. */
async function findsStop(c: Pr, r: { taskId: number; runId: number }): Promise<void> {
  await endRun(c.w.db, r.runId, { end: "outcome", outcome: "replied", result: { summary: "s", findings: [{ title: "Drops the last row", detail: "x", blocking: true, class: "regression", stop: "regression", file: "a.rs", line: 1 }] } }, { at: at(2) });
  await send(c, { kind: "run-ended", ...r }, 2);
  assert.deepEqual((await row(c)).parts.map((p) => [p.stop, p.taskId]), [["regression", r.taskId]]);
}
const runs = (what: string, kind: TaskSpec["kind"], scope: string | null = null, trigger: object = {}): Case => ({ what, stays: true, act: (c) => running(c, kind, scope, trigger) });

async function ownCi(c: Pr, overall: string, checks: object[]): Promise<void> {
  await set(c, "pr_checks", "overall = ?, checks = ?", overall, JSON.stringify(checks));
  await savePrHeadFailures(c.w.db, { repo: "app", headSha: c.head, state: "read", keys: { test: { steps: [], tests: ["parses_flag"], summary: null, bad: null, runId: null, run: null } }, reason: null, readAt: at(0) });
  await send(c, { kind: "checks-changed", head: c.head });
}
export const byRule = (c: Pr) => set(c, "item_state", "approved_by = ?, started_by = ?", AUTO_RULE, AUTO_RULE);

/** The next step of the PR reads its content from GitHub, which says `says`. */
export async function contentSays(c: Pr, says: Awaited<ReturnType<SensitiveRead>>, min = 1): Promise<void> {
  content.set(c.item.number, says);
  forgetFactsCaches();
  await recheckItem(c.w.db, c.item, at(min), "recheck");
}
export const unreadContent = (c: Pr, min?: number) => contentSays(c, { diffError: "HTTP 502" }, min);
/** The content check's answer the PR was queued on, by rules before this deploy's: the head is read again. */
const earlierAnswer = (c: Pr) => saveSensitive(c.w.db, [{ item: c.item, answer: { head: c.head, base: "main", rules: "earlier", reasons: [], at: at(0) } }]);

/** The answer to the question whether to merge with a regression a review found. */
const answers = (...commands: object[]) => async (c: Pr): Promise<void> => {
  await regression(c);
  const question = (await openQuestion(c.w.db, c.item))!;
  await send(c, { kind: "answer", by: { login: "maint", at: at(2), via: "github" }, questionId: question.id, text: "x", commands }, 2);
};
export async function regression(c: Pr): Promise<void> {
  await parts(c, part("listed", { stop: "regression", class: "regression" }));
  await recheckItem(c.w.db, c.item, at(1), "recheck");
  assert.equal((await row(c)).state, "asking");
}

export const TABLE: Record<Kind, Case[]> = {
  opened: [event("the PR is seen again", { kind: "opened", itemKind: "pr" })],
  "head-moved": [
    { what: "the author pushes", stays: true, alone: "leaves", moves: true, act: (c) => moved(c, false) },
    { what: "AutoCraft's own fix is pushed", stays: true, alone: "leaves", moves: true, act: (c) => moved(c, true) },
    { what: "the author pushes, with a part that stops the automatic rule from a review whose head is not known", stays: false, moves: true, act: async (c) => { await byRule(c); await moved(c, false); await parts(c, part("listed", { stop: "regression", class: "regression" })); await recheckItem(c.w.db, c.item, at(1), "recheck"); } },
    { what: "the author pushes, and then a review of the approved version finds a part that stops the automatic rule", stays: false, moves: true, act: async (c) => { await byRule(c); const r = await running(c, "review", "full"); await moved(c, false); await findsStop(c, r); } },
    { what: "the author pushes, and then a review of the newer commits finds a part that stops the automatic rule", stays: true, alone: "leaves", moves: true, act: async (c) => { await byRule(c); await moved(c, false); await findsStop(c, await running(c, "review", "full", {}, newOf(c.item.number))); } },
  ],
  "checks-changed": [
    { what: "the PR's own CI turns red", stays: true, alone: "leaves", act: (c) => ownCi(c, "failure", [{ name: "test", state: "failure" }]) },
    { what: "the PR's own CI runs again", stays: true, act: (c) => ownCi(c, "pending", [{ name: "test", state: "pending" }]) },
    { what: "the PR's checks are not read", stays: true, act: async (c) => { await sql(c.w, "DELETE FROM pr_checks WHERE number = ?", c.item.number); await send(c, { kind: "checks-changed", head: c.head }); } },
  ],
  "files-read": [event("its files are read", (c) => ({ kind: "files-read", head: c.head }))],
  "outside-read": [{ what: "another reviewer's finding is read", stays: true, act: async (c) => { await saveOutsideRead(c.w.db, c.item, c.head, [FINDING], at(1)); await send(c, { kind: "outside-read", head: c.head, readAt: at(1) }); } }],
  "outside-listed": [event("a fix-up lists findings", { kind: "outside-listed", taskId: 1, n: 3 })],
  "outside-fix": [event("a fix-up of the version before has a change", { kind: "outside-fix", taskId: 1 })],
  "draft-changed": [{ what: "it becomes a draft", stays: false, flow: true, act: async (c) => { for (const t of ["items", "pr_checks"]) await set(c, t, "is_draft = 1"); await send(c, { kind: "draft-changed", draft: true }); } }],
  "base-changed": [{ what: "its base changes", stays: false, act: async (c) => { await set(c, "items", "base_ref = 'dev'"); await send(c, { kind: "base-changed", base: "dev" }); } }],
  "mergeable-changed": [{ what: "GitHub says it conflicts", stays: true, alone: "leaves", act: async (c) => { await set(c, "pr_checks", "mergeable = 'CONFLICTING'"); await send(c, { kind: "mergeable-changed", mergeable: "conflicting" }); } }],
  comment: [event("someone comments", { kind: "comment", author: "maint", commentId: "c1" })],
  "review-submitted": [
    { what: "a writer requests changes", stays: false, flow: true, act: async (c) => {
      await saveGates(c.w.db, [{ repo: "app", number: c.item.number, blocked: 1, by_login: "boss", reviews: JSON.stringify([{ login: "boss", state: "CHANGES_REQUESTED", at: at(1), id: "R1" }]), read_at: at(1) }]);
      await send(c, { kind: "review-submitted", reviewer: "boss", state: "CHANGES_REQUESTED" });
    } },
    event("a review comments", { kind: "review-submitted", reviewer: "boss", state: "COMMENTED" }),
  ],
  merged: [],
  closed: [{ what: "it is closed", stays: false, act: async (c) => { await set(c, "items", "state = 'CLOSED'"); await send(c, { kind: "closed", by: "maint" }); } }],
  reopened: [event("it is reopened, which starts anew", { kind: "reopened" }, false)],
  command: [
    { what: "merge again", stays: true, act: says(merge) },
    { what: "merge again on the automatic rule's approval, with a finding listed", stays: true, act: async (c) => { await byRule(c); await parts(c, part("listed")); await says(merge)(c); } },
    { what: "fix-up and merge", stays: true, act: async (c) => { await parts(c, part("listed")); await says({ word: "fix", parts: null }, merge)(c); } },
    { what: "review", stays: true, act: says({ word: "review" }) },
    { what: "review and merge", stays: true, act: says({ word: "merge", fullReview: true }) },
    { what: "a question", stays: true, act: says({ word: "do", form: "read-only", instructions: "why?" }) },
    { what: "weight", stays: true, act: says({ word: "weight", weight: 90 }) },
    { what: "fix 1", stays: false, flow: true, act: async (c) => { await parts(c, part("listed")); await says({ word: "fix", parts: [1] })(c); } },
    { what: "fix-up", stays: false, act: async (c) => { await parts(c, part("listed")); await says({ word: "fix", parts: null })(c); } },
    { what: "update", stays: false, act: says({ word: "update" }) },
    { what: "an instruction to change", stays: false, act: says({ word: "do", form: "push", instructions: "rename the flag" }) },
    { what: "an instruction to change, with a merge", stays: false, act: says({ word: "do", form: "push", instructions: "rename the flag" }, merge) },
    { what: "ask author", stays: false, act: says({ word: "ask-author" }) },
    { what: "hold", stays: false, flow: true, act: says({ word: "hold" }) },
    { what: "backlog", stays: false, act: says({ word: "backlog" }) },
    { what: "release", stays: false, flow: true, act: says({ word: "release" }) },
    { what: "close", stays: false, act: says({ word: "close" }) },
    { what: "after an open item", stays: false, flow: true, act: says({ word: "after", on: [OTHER] }) },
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
  "links-changed": [event("a linked item changes", { kind: "links-changed", from: OTHER })],
  "permissions-granted": [event("the app gains permissions", { kind: "permissions-granted", owner: "o" })],
  carried: [],
  "carry-ended": [event("an earlier carry ends", (c) => ({ kind: "carry-ended", head: c.head, since: T0, why: "refused" }))],
  "carry-back": [],
  "run-claimed": [
    runs("a fix-up runs", "fix", null, { parts: [1] }), runs("a fix-up of outside findings runs", "fix", null, { parts: [], outsideOnly: true }), runs("a review runs", "review", "full"),
    runs("a CI fix runs", "ci-fix"), runs("an autorepin runs", "do", "push", { preset: "autorepin" }), runs("a takeover runs", "do", "push", { preset: "takeover" }), runs("a question is answered", "do", "read-only"),
  ],
  "run-ended": [
    { what: "a review ends with a blocker planned", stays: true, act: async (c) => { await parts(c, part("planned")); await recheckItem(c.w.db, c.item, at(1), "recheck"); } },
    { what: "a review leaves a regression to a person", stays: true, act: regression },
    { what: "a review finds a part that stops the automatic rule", stays: false, flow: true, act: async (c) => { await byRule(c); await regression(c); } },
  ],
  "run-lost": [{ what: "a run is lost", stays: true, act: async (c) => { const r = await running(c, "review", "full"); await send(c, { kind: "run-lost", ...r, layer: "runner", error: "gone" }); } }],
  "task-stranded": [{ what: "a task is stranded", stays: true, act: async (c) => { const r = await running(c, "review", "full"); await send(c, { kind: "task-stranded", ...r }); } }],
  "merge-event": [
    told("a landing fails for a reason that passes", { kind: "refused", reason: "HTTP 502", canClear: true, batch: 1 }, true),
    told("a rule only a person can clear refuses the landing", { kind: "refused", reason: "a review is required", canClear: false, batch: 1 }, false, true),
    told("the train finds that it does not merge", { kind: "needs-resolution", base: "e".repeat(40) }, false, true),
  ],
  "effect-failed": [event("a write fails", { kind: "effect-failed", effectId: 1, effect: "comment", error: "x" })],
  sweep: [
    event("the sweep", { kind: "sweep" }),
    { what: "reads that failed: reviews, the approver's access, pins", stays: true, act: async (c) => {
      await sql(c.w, "INSERT INTO review_gates (repo, number, failures, failed_at, approver_failures, approver_failed_at) VALUES ('app', ?, 3, ?, 3, ?) ON CONFLICT (repo, number) DO UPDATE SET failures = 3, failed_at = excluded.failed_at", c.item.number, at(0), at(0));
      await send(c, { kind: "sweep" });
    } },
    { what: "the automatic rule's content check, made when it was queued, cannot be made again", stays: true, alone: "held", act: async (c) => { await byRule(c); await earlierAnswer(c); await unreadContent(c); } },
    { what: "the automatic rule's content check finds something", stays: false, flow: true, act: async (c) => { await byRule(c); await contentSays(c, ["changes the README"]); } },
    { what: "the approver lost write access", stays: false, flow: true, act: async (c) => {
      await set(c, "item_state", "approved_by = 'left'");
      await savePermissions(c.w.db, [{ login: "left", repo: "app", permission: "read", checkedAt: new Date().toISOString() }] as never);
      await send(c, { kind: "sweep" });
    } },
  ],
  migrated: [event("the row is migrated", { kind: "migrated" })],
};
/** Kinds with no row above: a merge by hand is the car's to keep (by-hand.ts), and a carry is of a PR that has no work of its own. */
export const ELSEWHERE: readonly Kind[] = ["merged", "carried", "carry-back"];

export type Named = Case & { name: string };
export const CASES: Named[] = Object.entries(TABLE).flatMap(([kind, cases]) => cases.map((c) => ({ ...c, name: `${kind}: ${c.what}` })));

export const leavers = (events: readonly MergeEvent[]): number[] => events.flatMap((e) => (e.kind === "left-car" && !e.landed ? [e.item.number] : [])).sort((a, b) => a - b);

/** A world with a PR per case, in which each case happened to its PR; `after` runs right after each. */
export async function happened(cases: readonly Named[], o: { start?: (w: World) => Promise<unknown>; after?: (pr: Pr, c: Named) => Promise<void> } = {}): Promise<{ w: World; prs: Pr[]; moved: Pr[] }> {
  const { w, prs } = await placeWorld(cases.length);
  await o.start?.(w);
  for (const [i, c] of cases.entries()) {
    await c.act(prs[i]!);
    await o.after?.(prs[i]!, c);
  }
  return { w, prs, moved: prs.filter((_, i) => cases[i]!.moves) };
}

const REPINNED = "9".repeat(40);
/** Each gives whether the car went on as it was after its cases happened. */
export const PHASES: Record<string, (cases: readonly Named[]) => Promise<{ kept: boolean; events: MergeEvent[]; w: World }>> = {
  "a car whose CI runs": async (cases) => {
    const { w, prs, moved } = await happened(cases);
    const { events } = await pass(w, { green: false, moved });
    const { cars } = await loadTrain(w.db, "app");
    return { w, events, kept: cars.length === 1 && cars[0]!.id === 1 && prs.every((c) => cars[0]!.members.some((m) => m.number === c.item.number && m.head === c.head)) };
  },
  "a car whose CI has not started": async (cases) => {
    const { w, moved } = await happened(cases, { start: (x) => awaitLockfile(x.db) });
    await lockfileDone(w.db, REPINNED);
    const { events, writes } = await pass(w, { green: false, moved });
    return { w, events, kept: writes.some((x) => x.startsWith(`push ${REPINNED}:`)) };
  },
  "the landing of a green car": async (cases) => {
    const { w, moved } = await happened(cases);
    const { events, writes } = await pass(w, { green: true, moved });
    return { w, events, kept: writes.some((x) => x.startsWith(`push ${TIP}:`)) };
  },
};
