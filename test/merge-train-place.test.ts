// What becomes of an approved version that has its place in a merge car at whatever happens on its PR (src/item/riding.ts placeHolds),
// over the real item core, train, guard and writes and a fake GitHub. The table is the specification: a decision per kind of item
// event, each checked in a car whose CI runs, in one whose CI has not started, and at the landing of a green one.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { loadItemRow } from "../src/data/item/index.ts";
import { loadTrain, savePrHeadFailures } from "../src/data/merge/index.ts";
import { saveGates } from "../src/data/mirror/index.ts";
import { insertRun, insertTask, saveOutsideRead } from "../src/data/task/index.ts";
import { AUTO_RULE, type ItemEvent } from "../src/item/contract.ts";
import { forgetFactsCaches, installFactsDeps } from "../src/item/facts.ts";
import { recheckItem, reduceItem } from "../src/item/reduce.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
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
/** `stays`: the version keeps its place, and lands. `heads`: PR 1's head on GitHub since. */
type Case = { what: string; stays: boolean; act: (w: World) => Promise<unknown>; head?: string };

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

/** A task of AutoCraft's on PR 1 that a runner took. */
async function running(w: World, kind: TaskSpec["kind"], scope: string | null = null, trigger: object = {}): Promise<{ taskId: number; runId: number }> {
  const task = await insertTask(w.db, { item: PR, kind, scope, pushes: kind !== "review" && scope !== "read-only", instruction: null, trigger, requestedBy: null, headAtStart: HEAD } as TaskSpec, at(0));
  await sql(w, "UPDATE tasks SET state = 'running' WHERE id = ?", task.id);
  const run = await insertRun(w.db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: at(0) });
  await send(w, { kind: "run-claimed", taskId: task.id, runId: run.id, runner: "maint" }, 0);
  return { taskId: task.id, runId: run.id };
}
const runs = (what: string, kind: TaskSpec["kind"], scope: string | null = null, trigger: object = {}): Case => ({ what, stays: true, act: (w) => running(w, kind, scope, trigger) });

async function ownCi(w: World, overall: string, checks: object[]): Promise<void> {
  await sql(w, "UPDATE pr_checks SET overall = ?, checks = ? WHERE repo = 'app' AND number = 1", overall, JSON.stringify(checks));
  await savePrHeadFailures(w.db, { repo: "app", headSha: HEAD, state: "read", keys: { test: { steps: [], tests: ["parses_flag"], summary: null, bad: null, runId: null, run: null } }, reason: null, readAt: at(0) });
  await send(w, { kind: "checks-changed", head: HEAD });
}
const byRule = (w: World) => sql(w, "UPDATE item_state SET approved_by = ?, started_by = ? WHERE number = 1", AUTO_RULE, AUTO_RULE);

const TABLE: Record<Kind, Case[]> = {
  opened: [event("the PR is seen again", { kind: "opened", itemKind: "pr" })],
  "head-moved": [
    { what: "the author pushes", stays: true, head: NEW, act: (w) => moved(w, false) },
    { what: "AutoCraft's own fix is pushed", stays: true, head: NEW, act: (w) => moved(w, true) },
  ],
  "checks-changed": [
    { what: "the PR's own CI turns red", stays: true, act: (w) => ownCi(w, "failure", [{ name: "test", state: "failure" }]) },
    { what: "the PR's own CI runs again", stays: true, act: (w) => ownCi(w, "pending", [{ name: "test", state: "pending" }]) },
    { what: "the PR's checks are not read", stays: true, act: async (w) => { await sql(w, "DELETE FROM pr_checks WHERE number = 1"); await send(w, { kind: "checks-changed", head: HEAD }); } },
  ],
  "files-read": [event("its files are read", { kind: "files-read", head: HEAD })],
  "outside-read": [{ what: "another reviewer's finding is read", stays: true, act: async (w) => { await saveOutsideRead(w.db, PR, HEAD, [FINDING], at(1)); await send(w, { kind: "outside-read", head: HEAD, readAt: at(1) }); } }],
  "outside-listed": [event("a fix-up lists findings", { kind: "outside-listed", taskId: 1, n: 3 })],
  "outside-fix": [event("a fix-up of the version before has a change", { kind: "outside-fix", taskId: 1 })],
  "draft-changed": [{ what: "it becomes a draft", stays: false, act: async (w) => { for (const t of ["items", "pr_checks"]) await sql(w, `UPDATE ${t} SET is_draft = 1 WHERE repo = 'app' AND number = 1`); await send(w, { kind: "draft-changed", draft: true }); } }],
  "base-changed": [{ what: "its base changes", stays: false, act: async (w) => { await sql(w, "UPDATE items SET base_ref = 'dev' WHERE number = 1"); await send(w, { kind: "base-changed", base: "dev" }); } }],
  "mergeable-changed": [{ what: "GitHub says it conflicts", stays: true, act: async (w) => { await sql(w, "UPDATE pr_checks SET mergeable = 'CONFLICTING' WHERE number = 1"); await send(w, { kind: "mergeable-changed", mergeable: "conflicting" }); } }],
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
  answer: [event("an answer to a question that is not open", { kind: "answer", by: { login: "maint", at: at(1), via: "github" }, questionId: 999, text: "yes", commands: [{ word: "yes" }] })],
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
    { what: "a review leaves a regression to a person", stays: true, act: async (w) => { await parts(w, part("listed", { stop: "regression", class: "regression" })); await recheckItem(w.db, PR, at(1), "recheck"); assert.equal((await row(w)).state, "asking"); } },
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

test("every kind of item event has a decision", () => {
  const source = readFileSync(new URL("../src/item/contract.ts", import.meta.url), "utf8");
  const type = source.slice(source.indexOf("export type ItemEvent ="), source.indexOf("export type RecheckEvent ="));
  const named = [...type.matchAll(/^ {2}\| (\w+Event)$/gm)].map((m) => new RegExp(`export type ${m[1]} = \\{ kind: "([\\w-]+)"`).exec(source)![1]!);
  const kinds = [...type.matchAll(/^ {2}\| \{ kind: "([\w-]+)"/gm)].map((m) => m[1]!);
  const decided = Object.entries(TABLE).filter(([k, c]) => c.length || ELSEWHERE.includes(k as Kind)).map(([k]) => k);
  assert.deepEqual([...new Set([...kinds, ...named])].sort(), decided.sort());
});
