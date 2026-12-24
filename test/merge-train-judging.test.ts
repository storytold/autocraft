// Other reviewers' findings on a PR in a merge car, over the real item core, train and guard and a fake GitHub: AutoCraft judges and
// fixes them beside the car, which lands the approved version meanwhile.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Command } from "../src/commands/contract.ts";
import { effectsOf, loadItemRow } from "../src/data/item/index.ts";
import { bindTaskSession, endRun, insertRun, insertSession, insertTask, moveTask, saveOutsideRead, tasksOf } from "../src/data/task/index.ts";
import { guardLand, guardTaskPush, type Live } from "../src/github/guard.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { forgetFactsCaches, installFactsDeps } from "../src/item/facts.ts";
import { recheckItem, reduceItem } from "../src/item/reduce.ts";
import { views } from "../src/item/view.ts";
import { forgetTold } from "../src/merge/train/pass.ts";
import { statusText } from "../src/prstatus/status.ts";
import type { OutsideOutcome, RunEnd, Task, TaskResult } from "../src/task/contract.ts";
import { asJob } from "./budgets/budget.ts";
import { carWorld, headOf, onePass, PASS_AT, TIP } from "./helpers/train-world.ts";
import { T0, type World } from "./world-db.ts";

afterEach(() => { installFactsDeps({}); forgetFactsCaches(); forgetTold(); });

const PR = { repo: "app", number: 1 };
const HEAD = headOf(1);
const at = (min: number): string => new Date(PASS_AT.getTime() + min * 60_000).toISOString();
const row = async (w: World) => (await loadItemRow(w.db, PR))!;
/** GitHub's thread of the bot's finding, and the finding as a reading stores it. */
const THREAD = { id: "T1", isResolved: false, isOutdated: false, path: "src/a.rs", line: 3, head: { nodes: [{ id: "C1", url: null, author: { login: "coderabbitai", __typename: "Bot" }, createdAt: T0, body: "The width overflows here." }] }, tail: { nodes: [] } };
const FINDING = { id: "T1", kind: "thread" as const, login: "coderabbitai", access: "app" as const, url: null, at: T0, file: "src/a.rs", line: 3 };

/** PRs 1 and 2 in a car whose CI runs. The automatic rule approved PR 1; its fix-ups for the bot's open finding are used up, so the finding is left. */
async function ruleCar(): Promise<World> {
  const w = await carWorld(2);
  forgetFactsCaches();
  installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
  await w.db.prepare("UPDATE item_state SET approved_by = ?, approved_via = 'auto', started_by = ?, started_at = ? WHERE number = 1").run(AUTO_RULE, AUTO_RULE, T0);
  await w.db.prepare("UPDATE tracked_repos SET fix_on = 1, merge_on = 1 WHERE name = 'app'").run();
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('pipeline_enabled', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
  const result = JSON.stringify({ change: { publicApi: false, defaultChange: false, feature: false } });
  await w.db.prepare("UPDATE tasks SET result = ? WHERE number = 1").run(result);
  await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, result, created_at, ended_at)
    VALUES ('app', 1, 'review', 'pre-merge', 0, '{}', ?, 'done', 'replied', ?, ?, ?)`).run(HEAD, result, T0, T0);
  const session = await insertSession(w.db, { item: PR, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: T0 });
  for (let i = 0; i < 2; i++) {
    const task = await insertTask(w.db, { item: PR, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [], outsideOnly: true }, requestedBy: null, headAtStart: HEAD }, T0);
    await moveTask(w.db, task.id, ["queued"], { state: "done", at: T0, outcome: "nothing-to-do", sessionId: session.id });
  }
  await w.db.prepare("UPDATE item_sessions SET state = 'ended', ended_at = ?").run(T0);
  await saveOutsideRead(w.db, PR, HEAD, [FINDING], at(0));
  await recheckItem(w.db, PR, at(0), "recheck");
  assert.equal((await row(w)).mergeQueued?.head, HEAD, "it rides with the finding left");
  return w;
}

const say = (w: World, min: number, ...commands: Command[]) =>
  reduceItem(w.db, { item: PR, at: at(min), key: `comment:${min}`, kind: "command", by: { login: "maint", at: at(min), via: "github" }, commands, text: "merge" });
const live = async (w: World) => (await tasksOf(w.db, PR)).filter((t) => t.state === "queued" || t.state === "running");

/** A Task Runner takes the PR's live task. */
async function claim(w: World, min: number): Promise<{ task: Task; ends: (end: RunEnd, min: number) => Promise<void> }> {
  const task = (await live(w))[0]!;
  const session = await insertSession(w.db, { item: PR, form: task.pushes ? "push" : "read-only", workspaceId: null, head: null, lastCallId: null, startedAt: at(min) });
  await bindTaskSession(w.db, task.id, session.id);
  await moveTask(w.db, task.id, ["queued"], { state: "running", at: at(min) });
  const run = await insertRun(w.db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: at(min) });
  await reduceItem(w.db, { item: PR, at: at(min), kind: "run-claimed", taskId: task.id, runId: run.id, runner: "maint" });
  return { task, ends: async (end, m) => {
    await endRun(w.db, run.id, end, { at: at(m) });
    await w.db.prepare("UPDATE item_sessions SET state = 'ended', ended_at = ? WHERE state = 'live'").run(at(m));
    await reduceItem(w.db, { item: PR, at: at(m), kind: "run-ended", taskId: task.id, runId: run.id });
  } };
}

const left = async (w: World) => (await effectsOf(w.db, PR)).filter((e) => e.effect.kind === "leave-merge").length;
/** One merge pass whose car's CI ended green `ended` minutes from PASS_AT, its clock, or goes on; the PRs that landed, those that left the car, and whether the first car's tip landed. */
async function pass(w: World, ended: number | "running" = 0): Promise<{ landed: boolean; gone: number[]; merged: number[] }> {
  const gone: number[] = [], merged: number[] = [];
  const { calls } = await asJob(w.db, () => onePass(w.db, {
    green: ended !== "running", ...(ended !== "running" && { ended: at(ended) }), threads: new Map([[1, [THREAD]]]),
    apply: async (e) => { if (e.kind === "left-car") gone.push(e.item.number); if (e.kind === "merged") merged.push(e.item.number); },
  }));
  return { landed: calls.writes.some((x) => x.startsWith(`push ${TIP}:`)), gone, merged };
}
const settled = (o: Partial<OutsideOutcome>): TaskResult => ({ summary: "Checked.", outsideN: 1, outside: [{ ...FINDING, n: 1, text: "The width overflows here.", outcome: "not-changed", reason: "src/a.rs:3 checks it", ...o } as OutsideOutcome] });
const open: Live = async () => ({ state: "OPEN", head: HEAD, draft: false, mergeable: "MERGEABLE" });

test("a car lands while a finding on one of its PRs is judged, and the finding is named", async () => {
  const w = await ruleCar();
  await say(w, 1, { word: "merge", fullReview: false });
  const fix = await claim(w, 2);
  assert.equal(fix.task.trigger.outsideOnly, true, "the new approval has the finding judged");
  const judged = await row(w);
  assert.deepEqual([judged.state, judged.approved?.login, judged.mergeQueued?.head, await left(w)], ["working", "maint", HEAD, 0]);
  assert.match(statusText([...(await views(w.db, [PR])).values()][0]!, { slug: null, base: null }).line, new RegExp(`approved version at ${HEAD.slice(0, 7)} stays in the merge train`));
  const merged: number[] = [];
  const { calls } = await asJob(w.db, () => onePass(w.db, { green: true, threads: new Map([[1, [THREAD]]]), apply: async (e) => { if (e.kind === "merged") merged.push(e.item.number); await reduceItem(w.db, { item: e.item, at: at(5), kind: "merge-event", event: e }); } }));
  assert.ok(calls.writes.some((x) => x.startsWith(`push ${TIP}:`)));
  assert.deepEqual(merged, [1, 2]);
  const after = await row(w);
  assert.deepEqual([after.state, after.outsideLeft?.why, after.outsideLeft?.findings.map((f) => f.id), (await live(w)).length], ["merged", "merged", ["T1"], 0]);
  await w.db.close();
});

test("a fix-up of a PR in its car pushes, and the approved version rides on", async () => {
  const w = await ruleCar();
  await say(w, 1, { word: "merge", fullReview: false });
  const { task } = await claim(w, 2);
  assert.ok(!("refused" in await guardTaskPush(w.db, PR, task.id, HEAD, open)));
  const pushed = "f".repeat(40);
  await w.db.prepare("UPDATE items SET head_oid = ? WHERE repo = 'app' AND number = 1").run(pushed);
  await reduceItem(w.db, { item: PR, at: at(4), kind: "head-moved", head: pushed, own: true, pusher: null });
  assert.deepEqual([(await row(w)).mergeRiding?.head, await left(w)], [HEAD, 0]);
  await w.db.close();
});

test("a finding confirmed as blocking asks a person beside the car, and is filed when the car lands first", async () => {
  const w = await ruleCar();
  await say(w, 1, { word: "merge", fullReview: false });
  const fix = await claim(w, 2);
  await fix.ends({ end: "outcome", outcome: "failed", why: "the push check refused the change", result: settled({ outcome: "fixed", blocking: true, title: "The width overflows", body: "At src/a.rs:3." }) }, 5);
  assert.deepEqual([(await row(w)).state, (await row(w)).mergeQueued?.head, await left(w)], ["asking", HEAD, 0]);
  await reduceItem(w.db, { item: PR, at: at(6), kind: "merge-event", event: { kind: "merged", item: PR, head: HEAD, sha: TIP, by: null } });
  const filed = (await effectsOf(w.db, PR)).flatMap((e) => (e.effect.kind === "open-issue" ? [e.effect.title] : []));
  assert.deepEqual(filed, ["The width overflows"]);
  await w.db.close();
});

test("a full review a person asked for that the landing came before is made after the merge", async () => {
  const w = await ruleCar();
  await say(w, 1, { word: "review" });
  assert.equal((await row(w)).mergeQueued?.head, HEAD);
  await reduceItem(w.db, { item: PR, at: at(6), kind: "merge-event", event: { kind: "merged", item: PR, head: HEAD, sha: TIP, by: null } });
  assert.deepEqual((await live(w)).map((t) => [t.kind, t.scope]), [["review", "post-merge"]]);
  await w.db.close();
});

test("a row a process of the version before held out while a finding was judged is in the queue", async () => {
  const w = await ruleCar();
  await w.db.prepare("UPDATE item_state SET merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL, merge_paused = ? WHERE repo = 'app' AND number = 1").run(JSON.stringify({ head: HEAD, at: at(0), judging: at(1) }));
  assert.ok(!("refused" in await guardLand(w.db, "app", [{ number: 1, head: HEAD }], open)));
  assert.deepEqual(await pass(w), { landed: true, gone: [], merged: [1, 2] });
  await w.db.close();
});
