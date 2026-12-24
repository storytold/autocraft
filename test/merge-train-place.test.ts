// What becomes of an approved version that has its place in a merge car at whatever happens on its PR (src/item/riding.ts placeHolds),
// over the real item core, train, guard and writes and a fake GitHub. The table (test/helpers/place-table.ts) is the specification: a
// decision per kind of item event. The cases share worlds, a PR each, and one case per outcome of placeHolds that ends a place is
// also alone in a car.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { loadTrain } from "../src/data/merge/index.ts";
import { guardLand, type Live } from "../src/github/guard.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import { byRule, contentSays, ELSEWHERE, forget, newOf, OTHER, pass, placeWorld, row, sql, TABLE, unreadContent, type Case, type Pr } from "./helpers/place-table.ts";
import { awaitLockfile, headOf, lockfileDone, TIP } from "./helpers/train-world.ts";
import type { World } from "./world-db.ts";

afterEach(forget);

type Named = Case & { name: string };
const CASES: Named[] = Object.entries(TABLE).flatMap(([kind, cases]) => cases.map((c) => ({ ...c, name: `${kind}: ${c.what}` })));
const STAYS = CASES.filter((c) => c.stays);
const namesOf = (cases: readonly Named[], prs: readonly Pr[], is: (pr: Pr, c: Named) => boolean): string[] => cases.filter((c, i) => is(prs[i]!, c)).map((c) => c.name);
const leavers = (events: readonly MergeEvent[]): number[] => events.flatMap((e) => (e.kind === "left-car" && !e.landed ? [e.item.number] : [])).sort((a, b) => a - b);

/** A world with a PR per case, in which each case happened to its PR; `after` runs right after each. */
async function happened(cases: readonly Named[], o: { start?: (w: World) => Promise<unknown>; after?: (pr: Pr, c: Named) => Promise<void> } = {}): Promise<{ w: World; prs: Pr[]; moved: Pr[] }> {
  const { w, prs } = await placeWorld(cases.length);
  await o.start?.(w);
  for (const [i, c] of cases.entries()) {
    await c.act(prs[i]!);
    await o.after?.(prs[i]!, c);
  }
  return { w, prs, moved: prs.filter((_, i) => cases[i]!.moves) };
}

test("in a car whose CI runs: the item keeps or ends the place as decided, the guard lands no other version, and the train rebuilds the car without those that left", async () => {
  const { w, prs, moved } = await happened(CASES, { after: async (pr, c) => {
    const { mergeQueued, mergeRiding } = await row(pr);
    assert.deepEqual([mergeQueued?.head, mergeRiding?.head], [c.stays && !c.moves ? pr.head : undefined, c.stays && c.moves ? pr.head : undefined], c.name);
  } });
  const live: Live = async (_repo, number) => ({ state: "OPEN", head: moved.some((c) => c.item.number === number) ? newOf(number) : headOf(number), draft: false, mergeable: "MERGEABLE" });
  const lands = new Set<Pr>();
  for (const pr of prs) if (!("refused" in await guardLand(w.db, "app", [{ number: pr.item.number, head: pr.head, car: 1 }], live))) lands.add(pr);
  assert.deepEqual(namesOf(CASES, prs, (pr, c) => lands.has(pr) !== c.stays), [], "the guard");

  const { events } = await pass(w, { green: false, moved });
  assert.deepEqual(leavers(events), prs.filter((_, i) => !CASES[i]!.stays).map((c) => c.item.number));
  const { cars } = await loadTrain(w.db, "app");
  assert.deepEqual(cars.flatMap((car) => car.members.map((m) => `${m.number}@${m.head}`)).sort(), [`${OTHER.number}@${headOf(OTHER.number)}`, ...prs.filter((_, i) => CASES[i]!.stays).map((c) => `${c.item.number}@${c.head}`)].sort());
  await w.db.close();
});

const REPINNED = "9".repeat(40);
/** Each gives whether the car went on as it was after its cases happened. */
const PHASES: Record<string, (cases: readonly Named[]) => Promise<{ kept: boolean; events: MergeEvent[]; w: World }>> = {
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

for (const [phase, run] of Object.entries(PHASES)) {
  test(`${phase} goes on with every version that stays`, async () => {
    const { w, kept, events } = await run(STAYS);
    assert.deepEqual(leavers(events), []);
    assert.equal(kept, true);
    await w.db.close();
  });
}

for (const c of CASES.filter((x) => x.flow)) {
  test(`${c.name}: the approved version leaves a car that has not started, and a green one, which does not land`, async () => {
    for (const phase of ["a car whose CI has not started", "the landing of a green car"]) {
      const { w, kept, events } = await PHASES[phase]!([c]);
      assert.deepEqual([kept, leavers(events)], [false, [2]], phase);
      await w.db.close();
    }
  });
}

test("in the queue in no car the same decisions hold, and AutoCraft starts no push of its own", async () => {
  const { w } = await happened(CASES, {
    start: (x) => sql(x, "UPDATE merge_batches SET state = 'superseded' WHERE repo = 'app'"),
    after: async (pr, c) => {
      const place = !c.stays || c.alone === "leaves" ? "none" : c.alone ?? "queued", { mergeQueued, mergePaused } = await row(pr);
      assert.deepEqual([mergeQueued?.head, mergePaused?.head], [place === "queued" ? pr.head : undefined, place === "held" ? pr.head : undefined], c.name);
      if (place !== "none") assert.deepEqual(await pushesOf(pr), [], c.name);
    },
  });
  await w.db.close();
});

/** AutoCraft's own pushing tasks on the PR that wait for a runner. */
const pushesOf = (c: Pr) => c.w.rows(`SELECT id FROM tasks WHERE number = ${c.item.number} AND state = 'queued' AND pushes = 1 AND requested_by IS NULL`);

test("a head whose content check was never answered keeps its car, which lands only once it is", async () => {
  const { w, prs: [c] } = await placeWorld(1);
  await byRule(c!);
  await unreadContent(c!);
  assert.equal((await row(c!)).approved?.login, AUTO_RULE);
  const held = await pass(w, { green: true });
  assert.deepEqual([leavers(held.events), held.writes.filter((x) => x.startsWith("push "))], [[], []]);
  assert.deepEqual((await loadTrain(w.db, "app")).cars.map((car) => [car.id, car.members.map((m) => m.number)]), [[1, [1, 2]]]);
  await contentSays(c!, [], 20);
  assert.ok((await pass(w, { green: true })).writes.some((x) => x.startsWith(`push ${TIP}:`)));
  await w.db.close();
});

test("every kind of item event has a decision", () => {
  const source = readFileSync(new URL("../src/item/contract.ts", import.meta.url), "utf8");
  const type = source.slice(source.indexOf("export type ItemEvent ="), source.indexOf("export type RecheckEvent ="));
  const named = [...type.matchAll(/^ {2}\| (\w+Event)$/gm)].map((m) => new RegExp(`export type ${m[1]} = \\{ kind: "([\\w-]+)"`).exec(source)![1]!);
  const kinds = [...type.matchAll(/^ {2}\| \{ kind: "([\w-]+)"/gm)].map((m) => m[1]!);
  const decided = Object.entries(TABLE).filter(([k, c]) => c.length || (ELSEWHERE as readonly string[]).includes(k)).map(([k]) => k);
  assert.deepEqual([...new Set([...kinds, ...named])].sort(), decided.sort());
});
