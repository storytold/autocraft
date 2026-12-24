// A PR of the automatic merge rule whose content check was never answered, while it is in a merge car: it keeps its car from landing and
// nothing else of the train, for a bounded time, and no version of it lands unread. Over the real item core, train, guard and writes and
// a fake GitHub.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { loadTrain } from "../src/data/merge/index.ts";
import { guardLand, type Live } from "../src/github/guard.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { recheckItem } from "../src/item/reduce.ts";
import { CONTENT_UNREAD_CAR_MS } from "../src/stages/registry.ts";
import { at, byRule, contentSays, forget, leavers, moved, newOf, OTHER, pass, placeWorld, row, sql, unreadContent, type Pr } from "./helpers/place-table.ts";
import { headOf, leaveQueue, TIP } from "./helpers/train-world.ts";
import type { World } from "./world-db.ts";

afterEach(forget);

const cars = async (w: World): Promise<[number[], string][]> => (await loadTrain(w.db, "app")).cars.map((c) => [c.members.map((m) => m.number), c.state]);
/** A little less than the time a car waits for the check, and that time, in minutes before the pass. */
const BOUND = CONTENT_UNREAD_CAR_MS / 60_000, SOON = 1 - BOUND, LATE = -BOUND;

/** The last PR of a world of `n` after OTHER in `cars` cars, on the automatic rule's approval, unread since `min`. */
async function unreadWorld(n: number, o: { cars?: number; min?: number } = {}): Promise<{ w: World; c: Pr }> {
  const { w, prs } = await placeWorld(n, o.cars);
  const c = prs.at(-1) ?? { w, item: OTHER, head: headOf(OTHER.number) };
  await byRule(c);
  await unreadContent(c, o.min ?? 0);
  assert.deepEqual([(await row(c)).mergeQueued, (await row(c)).mergePaused?.head], [null, c.head]);
  return { w, c };
}

test("a red car goes on with its rerun, its triage and an ejection while the content of its last PR is unread", async () => {
  const first = await unreadWorld(1);
  await pass(first.w, { green: false, red: true });
  assert.ok((await first.w.rows("SELECT rerun_refused_at FROM merge_batches"))[0]!.rerun_refused_at, "the rerun is asked for, which the fake GitHub refuses");
  const again = await unreadWorld(1);
  await sql(again.w, "UPDATE merge_batches SET ci_reruns = 1");
  await pass(again.w, { green: false, red: true });
  assert.equal((await again.w.rows("SELECT id FROM tasks WHERE kind = 'ci-fix' AND number = 2")).length, 1, "its triage starts");
  const alone = await unreadWorld(0);
  await sql(alone.w, "UPDATE merge_batches SET ci_reruns = 1");
  assert.deepEqual((await pass(alone.w, { green: false, red: true })).events.filter((e) => e.kind === "ejected").map((e) => e.item.number), [1]);
});

test("a rebuilt car keeps a PR whose content is unread, and its CI starts", async () => {
  const { w } = await unreadWorld(2);
  await leaveQueue(w.db, 1);
  assert.deepEqual(leavers((await pass(w, { green: false })).events), [1]);
  assert.deepEqual(await cars(w), [[[2, 3], "open"]]);
});

test("a green car waits an hour for a content check, then lands without the PR, which queues again once the check is read", async () => {
  const soon = await unreadWorld(1, { min: SOON });
  assert.deepEqual(leavers((await pass(soon.w, { green: true })).events), []);
  assert.deepEqual(await cars(soon.w), [[[1, 2], "open"]]);

  const { w, c } = await unreadWorld(1, { min: LATE });
  const { events, writes } = await pass(w, { green: true });
  assert.deepEqual(leavers(events), [2]);
  assert.ok(!writes.some((x) => /^push \w+:refs\/heads\/main/.test(x)));
  assert.deepEqual(await cars(w), [[[1], "open"]]);
  const left = await row(c);
  assert.deepEqual([left.approved?.login, left.mergePaused?.head], [AUTO_RULE, c.head], "its approval and its place in the queue stay");
  await pass(w, { green: true });
  assert.deepEqual(await cars(w), [], "the rest lands");
  await contentSays(c, [], 60);
  assert.equal((await row(c)).mergeQueued?.head, c.head);
});

test("a PR whose content is unread stays in its car while no other PR waits for it, and while the car's CI runs", async () => {
  const alone = await unreadWorld(1, { cars: 2, min: LATE });
  await pass(alone.w, { green: true });
  assert.deepEqual(await cars(alone.w), [[[2], "open"]], "the car below landed");
  const running = await unreadWorld(1, { min: LATE });
  await pass(running.w, { green: false });
  assert.deepEqual(await cars(running.w), [[[1, 2], "open"]]);
});

test("a version whose content was never read does not ride after a push, also under a merge pause, and one that was read does", async () => {
  for (const read of [true, false]) {
    const { w, prs: [c] } = await placeWorld(1);
    await byRule(c!);
    await sql(w, "UPDATE tracked_repos SET merge_on = 0 WHERE name = 'app'");
    if (read) await recheckItem(w.db, c!.item, at(0), "recheck");
    else await unreadContent(c!, 0);
    assert.equal((await row(c!)).mergePaused?.head, c!.head);
    await moved(c!, false);
    assert.equal((await row(c!)).mergeRiding?.head, read ? c!.head : undefined, `read: ${read}`);
    await sql(w, "UPDATE tracked_repos SET merge_on = 1 WHERE name = 'app'");
    const live: Live = async () => ({ state: "OPEN", head: newOf(2), draft: false, mergeable: "MERGEABLE" });
    assert.equal("refused" in await guardLand(w.db, "app", [{ number: 2, head: c!.head, car: 1 }], live), !read, `read: ${read}`);
    const { writes } = await pass(w, { green: true, moved: [c!] });
    assert.equal(writes.some((x) => x.startsWith(`push ${TIP}:`)), read, `read: ${read}`);
  }
});
