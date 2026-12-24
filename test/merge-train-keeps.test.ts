// What a train keeps through the ends and waits a pass meets: a landing cut short, a pause, a refusal. Over the real item core, train, guard and writes and
// a fake GitHub.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { loadTrain, saveTrainMarks } from "../src/data/merge/index.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { forgetFactsCaches, installFactsDeps } from "../src/item/facts.ts";
import { reduceItem } from "../src/item/reduce.ts";
import { CAR_FIX_NOTE } from "../src/merge/train/ci.ts";
import { forgetTold } from "../src/merge/train/pass.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import { firstReads } from "../src/merge/train/reads.ts";
import { CAR_PUBLISH_TRIES } from "../src/stages/registry.ts";
import { asJob } from "./budgets/budget.ts";
import { carWorld, headOf, leaveQueue, onePass, PASS_AT, rideOn, TIP, type PassOptions } from "./helpers/train-world.ts";
import { T0, type World } from "./world-db.ts";

afterEach(() => { installFactsDeps({}); forgetFactsCaches(); forgetTold(); });

/** One merge pass whose events go to the item core, until `dead`: the process was killed. */
async function pass(w: World, o: Partial<PassOptions> & { dead?: () => boolean } = {}): Promise<MergeEvent[]> {
  const events: MergeEvent[] = [];
  await asJob(w.db, () => onePass(w.db, {
    green: true, ...o, ...(process.env.LOG ? { log: console.log } : {}),
    apply: async (event) => {
      if (o.dead?.()) return;
      events.push(event);
      await reduceItem(w.db, { item: event.item, at: new Date(PASS_AT.getTime() + 60_000).toISOString(), kind: "merge-event", event });
    },
  }));
  return events;
}

const kinds = (events: readonly MergeEvent[], kind: MergeEvent["kind"]): number[] => events.flatMap((e) => (e.kind === kind && "item" in e ? [e.item.number] : []));

const numbers = async (w: World): Promise<number[][]> => (await loadTrain(w.db, "app")).cars.map((c) => c.members.map((m) => m.number));

/** A landing of PRs 1 to 3 whose process is killed at its push. */
async function killedAtPush(): Promise<World> {
  const w = await carWorld(3, 2);
  let dead = false;
  await assert.rejects(pass(w, { dead: () => dead, pushFails: (ref) => { if (ref.includes("refs/heads/main")) { dead = true; throw new Error("killed"); } return false; } }));
  assert.ok(dead, "the landing reached its push");
  assert.deepEqual(await w.rows("SELECT number FROM item_state WHERE merge_head IS NOT NULL"), [], "the landing took its PRs out of the queue");
  return w;
}

test("a landing killed before its push leaves its cars as they are, and the next pass lands them", async () => {
  const w = await killedAtPush();
  const events = await pass(w);
  assert.deepEqual(kinds(events, "left-car"), []);
  assert.deepEqual(kinds(events, "merged"), [1, 2, 3]);
});

test("a landing that throws at its push is recorded by the next pass when the push went through, and made again when it did not", async () => {
  for (const through of [true, false]) {
    const w = await carWorld(3, 2);
    await assert.rejects(pass(w, { strict: true, pushFails: (ref) => { if (ref.includes("refs/heads/main")) throw new Error("out of time"); return false; } }));
    // Someone pushed to the default branch after the landing.
    const calls = { writes: [] as string[] };
    const events = await pass(w, { strict: true, calls, ...(through ? { main: "9".repeat(40) } : {}) });
    const what = `the push went through: ${through}`;
    assert.deepEqual([kinds(events, "left-car"), kinds(events, "merged")], [[], [1, 2, 3]], what);
    assert.deepEqual([calls.writes.some((x) => x.endsWith(":refs/heads/main")), (await loadTrain(w.db, "app")).cars], [!through, []], what);
  }
});

test("a landing killed after its push is recorded by the next pass, also when the default branch moved on since", async () => {
  for (const main of [TIP, "9".repeat(40)]) {
    const w = await killedAtPush();
    const events = await pass(w, { main });
    assert.deepEqual(kinds(events, "left-car"), []);
    assert.deepEqual(kinds(events, "merged"), [1, 2, 3], `with the default branch at ${main.slice(0, 7)}`);
    assert.deepEqual((await loadTrain(w.db, "app")).cars, []);
  }
});

test("a PR held in a car under a green one is taken out at once, whatever triage the cars up to the green one wait for", async () => {
  // Car 2 reads green with the wait note still on it, or is red under green car 3.
  for (const cars of [2, 3]) {
    const w = await carWorld(cars, cars);
    const redTip = "1".padEnd(40, "c");
    await w.db.prepare("UPDATE merge_batches SET fix_at = ?, summary = ? WHERE id = 2").run(PASS_AT.toISOString(), `${CAR_FIX_NOTE}; it waits for its triage in task #9`);
    await leaveQueue(w.db, 1);
    const events = await pass(w, cars === 3 ? { redTips: new Set([redTip]), red: true } : {});
    assert.deepEqual(kinds(events, "left-car"), [1]);
    assert.deepEqual((await loadTrain(w.db, "app")).cars.map((c) => c.members.map((m) => m.number)), cars === 3 ? [[2], [3]] : [[2]]);
  }
});

test("a red car keeps the PR its triage runs on while the session is live, also when the row lost its place in the queue", async () => {
  const w = await carWorld(2);
  const task = await insertTask(w.db, { item: { repo: "app", number: 2 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: 1, tip: TIP, base: "b".repeat(40), prs: [1, 2] } }, requestedBy: null, headAtStart: headOf(2) }, PASS_AT.toISOString());
  await w.db.prepare("UPDATE merge_batches SET ci_reruns = 1, fix_at = ?, fix_task = ?, summary = ?").run(PASS_AT.toISOString(), task.id, `${CAR_FIX_NOTE}; it waits for its triage in task #${task.id}`);
  await w.db.prepare("UPDATE item_state SET merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL WHERE number = 2").run();
  assert.deepEqual(kinds(await pass(w, { red: true, green: false }), "left-car"), []);
  assert.deepEqual(await numbers(w), [[1, 2]]);
  await w.db.prepare("UPDATE tasks SET state = 'cancelled', ended_at = ? WHERE id = ?").run(PASS_AT.toISOString(), task.id);
  await leaveQueue(w.db, 2);
  assert.deepEqual(kinds(await pass(w, { red: true, green: false }), "left-car"), [2], "what takes the PR out ends the session");
});

/** A merge pause of PR `n`, as the item core stores it. */
const pause = async (w: World, n: number): Promise<void> => {
  await w.db.prepare("UPDATE item_state SET wait_kind = 'paused', wait_ref = 'switch:app', wait_detail = ?, merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL, merge_paused = ? WHERE repo = 'app' AND number = ?")
    .run(JSON.stringify({ by: "switch", step: "merge" }), JSON.stringify({ head: headOf(n), at: T0 }), n);
};

test("a merge pause of every PR ends no car: one that failed or that a PR left waits, and a pause of some keeps theirs in the rebuilt cars", async () => {
  for (const why of ["red", "left"] as const) {
    for (const all of [true, false]) {
      const w = await carWorld(3, 3);
      const before = (await loadTrain(w.db, "app")).cars.map((c) => c.id);
      if (why === "red") await w.db.prepare("UPDATE merge_batches SET ci_reruns = 1 WHERE id = 1").run();
      else await leaveQueue(w.db, 1);
      for (const n of all ? [1, 2, 3] : [3]) if (n > 1 || why === "red") await pause(w, n);
      const events = await pass(w, why === "red" ? { red: true, redTips: new Set(["0".padEnd(40, "c")]), green: false } : { green: false });
      const what = `${why}, ${all ? "all" : "one"} paused`;
      assert.deepEqual(kinds(events, why === "red" ? "ejected" : "left-car"), all ? [] : [1], what);
      const cars = (await loadTrain(w.db, "app")).cars;
      if (all) assert.deepEqual(cars.map((c) => c.id), before, what);
      else assert.deepEqual([await numbers(w), cars.map((c) => c.state)], [[[2], [3]], ["open", "checking"]], what);
    }
  }
});

test("with the daily merge limit used up, an approved version that rides in a car has no car rebuilt for a PR that left", async () => {
  for (const used of [true, false]) {
    const w = await carWorld(3, 3);
    const before = (await loadTrain(w.db, "app")).cars.map((c) => c.id);
    if (used) await w.db.prepare("UPDATE stage_limits SET per_day = 0, limit_set = 1 WHERE step = 'merge'").run();
    await rideOn(w.db, 1);
    await leaveQueue(w.db, 2);
    await pause(w, 3);
    const events = await pass(w, { green: false, heads: new Map([[1, "f".repeat(40)]]) });
    assert.deepEqual(kinds(events, "left-car"), used ? [] : [2], `used up: ${used}`);
    if (used) assert.deepEqual((await loadTrain(w.db, "app")).cars.map((c) => c.id), before);
  }
});

/** The automatic rule's approved version of PR 1 rides in car 1 after a push, which a switch turned off holds, and with it the PRs `others`. */
async function switchOff(w: World, others: readonly number[]): Promise<void> {
  await rideOn(w.db, 1, AUTO_RULE);
  await w.db.prepare("UPDATE item_state SET approved_by = ?, started_by = ? WHERE number = 1").run(AUTO_RULE, AUTO_RULE);
  for (const n of others) await pause(w, n);
  await w.db.prepare("UPDATE tracked_repos SET merge_on = 0 WHERE name = 'app'").run();
}

test("a triage's verdict waits while a merge pause holds every PR, and is carried out once it lifts", async () => {
  const w = await carWorld(2);
  const at = PASS_AT.toISOString();
  const task = await insertTask(w.db, { item: { repo: "app", number: 2 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: 1, tip: TIP, base: "b".repeat(40), prs: [1, 2] } }, requestedBy: null, headAtStart: headOf(2) }, T0);
  await moveTask(w.db, task.id, ["queued"], { state: "done", at, outcome: "nothing-to-do", result: { summary: "x", carTriage: { verdict: "culprits", culprits: [1], why: "#1 breaks the build", ran: null } } });
  await switchOff(w, [2]);
  const moved = { heads: new Map([[1, "f".repeat(40)]]), green: false };
  assert.deepEqual(kinds(await pass(w, moved), "ejected"), []);
  assert.deepEqual(await numbers(w), [[1, 2]]);
  await w.db.prepare("UPDATE tracked_repos SET merge_on = 1 WHERE name = 'app'").run();
  assert.deepEqual(kinds(await pass(w, moved), "ejected"), [1]);
});

test("the wait for a triage's fix outlasts its bound while a merge pause holds every PR, and the fix goes in once it lifts", async () => {
  const w = await carWorld(2);
  const at = PASS_AT.toISOString();
  const task = await insertTask(w.db, { item: { repo: "app", number: 2 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: 1, tip: TIP, base: "b".repeat(40), prs: [1, 2] } }, requestedBy: null, headAtStart: headOf(2) }, T0);
  await moveTask(w.db, task.id, ["queued"], { state: "done", at, outcome: "pushed", result: { summary: "fixed", carFix: { commit: "f1".padEnd(40, "0"), tip: TIP } } });
  await w.db.prepare("UPDATE merge_batches SET ci_reruns = 1, fix_at = '2020-01-01T00:00:00.000Z', fix_task = ?, summary = ?").run(task.id, `${CAR_FIX_NOTE}; it waits for its triage in task #${task.id}`);
  for (const n of [1, 2]) await pause(w, n);
  const red = { red: true, green: false };
  await pass(w, red);
  assert.deepEqual(await numbers(w), [[1, 2]]);
  for (const n of [1, 2]) await w.db.prepare("UPDATE item_state SET merge_paused = NULL, merge_head = ?, merge_mode = 'batch', merge_queued_at = ? WHERE number = ?").run(headOf(n), T0, n);
  assert.deepEqual(kinds(await pass(w, red), "ejected"), []);
  assert.match(String((await w.rows("SELECT summary FROM merge_batches WHERE id = 1"))[0]!.summary), /CI fix from task #\d+ is in/);
});

test("the time a red car waits under a green one while a merge pause holds every PR does not count toward its hold", async () => {
  for (const paused of [true, false]) {
    const w = await carWorld(3, 3);
    // Car 1 is red after its rerun, under car 2, which is green; it began to wait long ago.
    await w.db.prepare("UPDATE merge_batches SET ci_reruns = 1 WHERE id = 1").run();
    const { marks } = await firstReads(w.db, "app", PASS_AT);
    await saveTrainMarks(w.db, "app", { ...marks, shield: { 1: "2020-01-01T00:00:00.000Z" } }, PASS_AT.toISOString());
    const red = { red: true, redTips: new Set(["0".padEnd(40, "c")]) };
    if (paused) {
      for (const n of [1, 2, 3]) await pause(w, n);
      assert.deepEqual(kinds(await pass(w, red), "ejected"), []);
      for (const n of [1, 3]) await w.db.prepare("UPDATE item_state SET merge_paused = NULL, merge_head = ?, merge_mode = 'batch', merge_queued_at = ? WHERE number = ?").run(headOf(n), T0, n);
    } else {
      await pause(w, 2);
    }
    assert.deepEqual(kinds(await pass(w, red), "ejected"), paused ? [] : [1], `paused before: ${paused}`);
  }
});

test("a car GitHub refuses to start gives its approved version a car of its own, and ends with it when the version rode alone", async () => {
  for (const alone of [false, true]) {
    const w = await carWorld(alone ? 1 : 2);
    await w.db.prepare("UPDATE merge_batches SET state = 'checking', branch = 'integration-app-new', pr_number = NULL, pr_url = NULL, pr_at = NULL, fork = NULL, summary = ?").run(`CI not started (start try ${CAR_PUBLISH_TRIES - 1}): refused`);
    await rideOn(w.db, 1);
    const events = await pass(w, { createFails: "pull request create failed: GraphQL: Validation failed (createPullRequest)", heads: new Map([[1, "f".repeat(40)]]) });
    assert.deepEqual(await numbers(w), alone ? [] : [[1]]);
    assert.deepEqual(kinds(events, "left-car"), alone ? [1] : [2]);
    assert.equal((await w.rows("SELECT state FROM merge_batches WHERE id = 1"))[0]!.state, "failed", "it counts for the publish backoff");
  }
});
