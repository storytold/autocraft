// What goes on beside an approved version that has its place in the merge train: AutoCraft's own pushes, a red car's triage, a push
// during a landing, and the end of a merge pause. What keeps or ends that place is test/merge-train-place.test.ts.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { addCarFix } from "../src/data/landing/index.ts";
import { loadItemRow, openQuestion } from "../src/data/item/index.ts";
import { loadTrain } from "../src/data/merge/index.ts";
import { moveTask, saveOutsideRead } from "../src/data/task/index.ts";
import { guardTaskPush, PLACE_HELD, type Live } from "../src/github/guard.ts";
import { recheckItem } from "../src/item/reduce.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import type { Car } from "../src/merge/train/types.ts";
import { at, FINDING, forget, moved, part, parts, pass, placeWorld, regression, row, running, send, sql, type Pr } from "./helpers/place-table.ts";
import { headOf, TIP } from "./helpers/train-world.ts";
import { T0, type World } from "./world-db.ts";

afterEach(forget);

test("AutoCraft's own push waits while the approved head is in no car, in one that keeps no version after a push, or landing; a person's does not", async () => {
  const open: Live = async () => ({ state: "OPEN", head: headOf(2), draft: false, mergeable: "MERGEABLE" });
  const cases: [string, string, boolean][] = [
    ["no car", "UPDATE merge_batches SET state = 'superseded'", true],
    ["a car of one that has not started", `UPDATE merge_batches SET state = 'checking', commit_sha = '${headOf(2)}'`, true],
    ["a car whose CI runs", "UPDATE merge_batches SET state = 'open'", false],
    ["the landing", `UPDATE item_state SET merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL, state = 'working', wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL, merge_started_head = '${headOf(2)}', merge_started_at = '${T0}', merge_started_call = '{"by":"batch","batch":1}' WHERE number = 2`, true],
  ];
  for (const [what, set, waits] of cases) {
    const { w, prs: [c] } = await placeWorld(1);
    await sql(w, set);
    const { taskId } = await running(c!, "fix", null, { parts: [1] }).catch(() => ({ taskId: 0 }));
    const g = await guardTaskPush(w.db, c!.item, taskId, c!.head, open);
    assert.equal("refused" in g && g.code === PLACE_HELD, waits, what);
    if (what !== "the landing") {
      await sql(w, "UPDATE tasks SET requested_by = ? WHERE id = ?", JSON.stringify({ login: "maint", at: T0, via: "github" }), taskId);
      assert.ok(!("refused" in await guardTaskPush(w.db, c!.item, taskId, c!.head, open)), what);
      assert.ok(!("refused" in await guardTaskPush(w.db, c!.item, taskId, c!.head, open, { ownBranch: true })), what);
    }
    await w.db.close();
  }
});

test("a push to a PR whose car holds a resolution of its conflict leaves the approved version landing, and that work is reviewed after it", async () => {
  for (const own of [true, false]) {
    const { w, prs: [c] } = await placeWorld(1);
    await sql(w, "UPDATE merge_batch_prs SET resolved = 1 WHERE number = 2");
    await moved(c!, own);
    assert.equal((await row(c!)).mergeRiding?.head, c!.head);
    const { writes } = await pass(w, { green: true, moved: [c!] });
    assert.ok(writes.some((x) => x.startsWith(`push ${TIP}:`)));
    assert.equal((await row(c!)).mergeLanded?.head, c!.head);
    assert.equal((await w.rows("SELECT id FROM tasks WHERE number = 2 AND scope = 'post-merge'")).length, 1);
    await w.db.close();
  }
});

test("a PR GitHub shows as a draft at the landing leaves its car and the queue, at the approved head and after a push", async () => {
  for (const pushed of [false, true]) {
    const { w, prs: [c] } = await placeWorld(1);
    if (pushed) await moved(c!, false);
    const { events, writes } = await pass(w, { green: true, moved: pushed ? [c!] : [], drafts: [c!] });
    assert.ok(!writes.some((x) => x.startsWith(`push ${TIP}:`)), `pushed: ${pushed}`);
    assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [2], `pushed: ${pushed}`);
    await recheckItem(w.db, c!.item, at(6), "recheck");
    const { mergeQueued, mergeRiding } = await row(c!);
    assert.deepEqual([mergeQueued ?? null, mergeRiding ?? null], [null, null], `pushed: ${pushed}`);
    await w.db.close();
  }
});

/** A pass over a car whose CI is red, after its rerun, with a failure no log names a PR for. */
const redPass = async (w: World): Promise<{ events: MergeEvent[]; cars: Car[] }> =>
  ({ events: (await pass(w, { green: false, red: true })).events, cars: (await loadTrain(w.db, "app")).cars });

test("a red car's triage starts at once beside whatever its last PR has: an open question and a review go on, a fix of AutoCraft's gives way, and the car is rebuilt with the triage's fix", async () => {
  const cases: [string, (c: Pr) => Promise<unknown>, "starts" | "none"][] = [
    ["a finding, a question and a review", async (c) => {
      await parts(c, part("listed", { stop: "regression", class: "regression" }));
      await saveOutsideRead(c.w.db, c.item, c.head, [FINDING], at(1));
      await recheckItem(c.w.db, c.item, at(1), "recheck");
      assert.ok(await openQuestion(c.w.db, c.item));
      await running(c, "review", "pre-merge");
    }, "starts"],
    ["a fix of AutoCraft's", (c) => running(c, "fix", null, { parts: [1] }), "starts"],
    ["a session a person started", async (c) => {
      const { taskId } = await running(c, "do", "push");
      await sql(c.w, "UPDATE tasks SET requested_by = 'maint', requested_via = 'github' WHERE id = ?", taskId);
    }, "none"],
  ];
  for (const [what, act, triage] of cases) {
    const { w, prs: [last] } = await placeWorld(1);
    const LAST = last!.item;
    await sql(w, "UPDATE merge_batches SET ci_reruns = 1");
    await act(last!);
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
  }
});

test("a push during a landing that is refused, while a question is open, leaves the approved version its place", async () => {
  const { w, prs: [c] } = await placeWorld(1);
  await regression(c!);
  const tell = (min: number, e: object) => send(c!, { kind: "merge-event", event: { item: c!.item, head: c!.head, ...e } }, min);
  await tell(2, { kind: "merge-started", call: { by: "batch", batch: 1 } });
  await moved(c!, false);
  await tell(4, { kind: "refused", reason: "HTTP 502", canClear: true, batch: 1 });
  assert.equal((await row(c!)).mergeRiding?.head, c!.head);
  assert.ok((await pass(w, { green: true, moved: [c!] })).writes.some((x) => x.startsWith(`push ${TIP}:`)));
  await w.db.close();
});

test("a place that comes back after a merge pause wakes the pass, also while other work decides", async () => {
  const { w, prs: [c] } = await placeWorld(1);
  await regression(c!);
  await sql(w, "UPDATE item_state SET merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL, merge_paused = ? WHERE number = 2", JSON.stringify({ head: c!.head, at: T0 }));
  await sql(w, "DELETE FROM effects");
  await recheckItem(w.db, c!.item, at(3), "recheck");
  assert.equal((await row(c!)).mergeQueued?.head, c!.head);
  assert.equal((await w.rows("SELECT id FROM effects WHERE kind = 'request-merge'")).length, 1);
  await w.db.close();
});
