// What a train keeps through the ends and waits a pass meets: a landing cut short, a pause, a refusal. Over the real item core, train, guard and writes and
// a fake GitHub.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { loadTrain } from "../src/data/merge/index.ts";
import { forgetFactsCaches, installFactsDeps } from "../src/item/facts.ts";
import { reduceItem } from "../src/item/reduce.ts";
import { forgetTold } from "../src/merge/train/pass.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import { asJob } from "./budgets/budget.ts";
import { carWorld, onePass, PASS_AT, TIP, type PassOptions } from "./helpers/train-world.ts";
import type { World } from "./world-db.ts";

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
