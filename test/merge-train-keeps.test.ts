// What a train keeps through the ends and waits a pass meets: a landing cut short, a pause, a refusal. Over the real item core, train, guard and writes and
// a fake GitHub.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { loadTrain } from "../src/data/merge/index.ts";
import { insertTask } from "../src/data/task/index.ts";
import { forgetFactsCaches, installFactsDeps } from "../src/item/facts.ts";
import { reduceItem } from "../src/item/reduce.ts";
import { CAR_FIX_NOTE } from "../src/merge/train/ci.ts";
import { forgetTold } from "../src/merge/train/pass.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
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
