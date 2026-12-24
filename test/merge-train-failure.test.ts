// Failure handling of the merge train (src/merge/train/failure.ts): a culprit leaves the train for good, a known flake is rerun only
// once, a K-split keeps the culprit in its first failing part, an ejection that did not remove the failure sends the PR back, and a
// car whose log names no PR goes to the model triage, whose verdict the train acts on while the cars above it are paused.
// The car CI is faked; the cars, ejections and events are real rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCars, loadEjections, loadEndedCarPrs, loadTrain, openBurst, recordCars, recordEjections, replaceCars, retireCarPrs, updateCars } from "../src/data/merge/train.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { addCarFix, addResolution, carFixesAt } from "../src/data/landing/index.ts";
import type { Db } from "../src/db/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { headFailures } from "../src/mainci/no-new.ts";
import { CAR_LOG_READ_MS } from "../src/stages/registry.ts";
import type { FailingTest } from "../src/item/contract.ts";
import type { BatchGit } from "../src/merge/batch-git.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import { loadBatchMembership, saveMainFailures, savePrHeadFailures } from "../src/data/merge/index.ts";
import type { buildCar } from "../src/merge/train/build.ts";
import { recordFlakes } from "../src/data/merge/flakes.ts";
import { carBaseline } from "../src/merge/train/redmain.ts";
import { applyVerdict, decideFailure, endRows, handleFailures, rebuildWithTriageFix, settleGreen, splitParts, startLayers, waitsForTriage, type RedFacts, type StartInput } from "../src/merge/train/failure.ts";
import { movedOnTop, prSlots, rebuildFrom, rebuildUnder, reusePrs } from "../src/merge/train/outside.ts";
import { repinFailed, startPending } from "../src/merge/train/pass.ts";
import { repinFailedText } from "../src/merge/train/repin.ts";
import { insertQuestion } from "../src/data/item/index.ts";
import type { Car, CarCi, CarCiReading, CarMember, Params, PassCtx, RerunStart, Riding, Waiting } from "../src/merge/train/types.ts";
import { CAR_FIX_NOTE, PAUSED_NOTE } from "../src/merge/train/ci.ts";
import type { CulpritCalls } from "../src/merge/train/culprit.ts";
import { parseCulpritReply, type CulpritAsk } from "../src/merge/train/culprit-ask.ts";
import type { CarTriage } from "../src/task/contract.ts";
import { loadOwners } from "../src/owners.ts";
import { testDatabase } from "./test-db.ts";

const REPO = "app";
const AT = "2026-12-01T10:00:00.000Z";
const LATER = "2026-12-01T10:20:00.000Z";
/** A car whose failed jobs were rerun in place once already, before its failure at AT. */
const RERUN = { ciReruns: 1, ciRerunAt: "2026-12-01T09:50:00.000Z" };
const PARAMS: Params = { repo: REPO, ciMs: 3_600_000, quietMs: 120_000, holdMs: 600_000, runs: 4, paceMs: 900_000, beta: 1, layer: 8, rate: 0.1 };

const member = (n: number): CarMember => ({ number: n, head: `head${n}`, resolved: false });
const waiting = (n: number): Waiting => ({ item: { repo: REPO, number: n }, head: `head${n}`, approver: null, queuedAt: AT, rank: {} as Waiting["rank"], redMain: null, resolution: null });
const failed = (at = AT): CarCiReading => ({ state: "failed", runs: [{ runId: 7, workflow: "ci", createdAt: AT, startedAt: AT, completedAt: at, conclusion: "failure", cancelled: false }], first: { runId: 7, job: "test", at }, at, ended: true });

type World = { ctx: PassCtx; events: MergeEvent[]; started: StartInput[]; reran: number[][]; failing: Map<string, FailingTest[]>; cancelled: number[] };

/** A pass context over `db` with a faked car CI; `start` opens the rebuilt cars as real rows, one car per layer. */
function worldOf(db: Db, queue: Waiting[]): World {
  const events: MergeEvent[] = [];
  const started: StartInput[] = [];
  const reran: number[][] = [];
  const failing = new Map<string, FailingTest[]>();
  const cancelled: number[] = [];
  const ci = {
    failing: async (car: Car) => failing.get(car.tip) ?? [],
    rerunFailed: async (_car: Car, ids: readonly number[]) => { reran.push([...ids]); return "started" as const; },
    cancel: async (car: Car) => { cancelled.push(car.id); return true; },
    close: async () => {},
    start: async () => ({ ok: true, pr: { number: 900, url: "https://example.test/pr/900" }, fork: `org/${REPO}`, at: LATER }),
  } as unknown as CarCi;
  const git = { git: async () => ({ code: 1, stdout: "", stderr: "" }), keepCar: async () => {}, missing: async () => [], must: async () => "" } as unknown as BatchGit;
  const ctx: PassCtx = {
    db, repo: REPO, ci, git, params: PARAMS, queue, now: new Date(LATER), dryRun: false,
    deps: { exec: async () => ({ code: 1, stdout: "", stderr: "" }), querier: {} as PassCtx["deps"]["querier"], now: () => new Date(LATER), root: "", mainHead: async () => null },
    emit: async (e) => { events.push(e); },
    log: () => {},
  };
  return { ctx, events, started, reran, failing, cancelled };
}

/** `git` that answers the commit before a tip's last merge (`<tip>~before`), and for which every car fix applies. */
const tipsGit = (git: BatchGit): BatchGit => ({
  ...git, keptCommit: async () => "kept",
  git: async (args: string[]) => ({ code: args[0] === "rev-parse" || args[0] === "rev-list" ? 0 : 1, stdout: args[0] === "rev-parse" ? `${args.at(-1)!.replace(/\^1$/, "")}~before\n` : "", stderr: "" }),
}) as unknown as BatchGit;

/** A split's parts, recorded and opened as real rows, one car per part, in the write that ends the cars they replace. */
const startInto = (w: World) => async (ctx: PassCtx, input: StartInput): Promise<Car[]> => {
  w.started.push(input);
  return replaceCars(ctx.db, REPO, endRows(input.ends, ctx.now.toISOString()), input.layers.map((l, i) => ({
    repo: REPO, base: input.base, tip: `part${i}`, below: input.below?.id ?? null, root: input.root, members: l.map((p) => ({ ...p, resolved: false })), splitOf: input.splitOf,
  })), ctx.now.toISOString(), "test");
};

/** The rebuild after an ejection with a car builder that merges every PR cleanly. */
const REBUILD = {
  who: { name: "bot", email: "bot@example.test" },
  build: async (_git: BatchGit, i: { base: string; prs: readonly { number: number; head: string }[] }) => ({
    tip: `${i.base}+${i.prs.map((p) => p.number).join("+")}`, merged: i.prs.map((p) => ({ ...p, commit: `m${p.number}`, resolved: false })), unresolved: [], later: [],
  }),
};

/** REBUILD's builder that merges each PR with its car fix onto the PRs before it (`<base>+<numbers>`), as the car builder does. */
const withFixes = async (git: BatchGit, i: Parameters<typeof REBUILD.build>[1] & Pick<Parameters<typeof buildCar>[1], "fix">) => {
  const r = await REBUILD.build(git, i);
  const merged = [];
  let onto = i.base;
  for (const m of r.merged) {
    const fix = await i.fix?.(m.number, m.head, onto);
    merged.push({ ...m, ...(fix ? { fix: fix.id } : {}) });
    onto += `+${m.number}`;
  }
  return { ...r, merged };
};

/** A stored moved car: `car`'s PRs built on top of the cars that were above it, with its triage or culprit call. */
async function moveUp(w: World, car: Car): Promise<Car> {
  const train = await loadTrain(w.ctx.db, REPO);
  const idx = train.cars.findIndex((c) => c.id === car.id);
  const cars = [...train.cars.filter((c) => c.id !== car.id), train.cars[idx]!];
  const after = await rebuildFrom(w.ctx, { ...train, cars }, idx, car.base, { text: "moved to the top", cause: "below" }, { ...REBUILD, onTop: { ...await movedOnTop(w.ctx, car), source: cars.length - 1 } });
  return after.cars.at(-1)!;
}

/** A migrated database; closing it drops it. */
async function migrated(): Promise<Db> {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  return Object.assign(db, { close: () => t.close() });
}

/** The PR of `m`, in car `car`, was pushed to: its approved version rides there, out of `w`'s queue, in its item's row and the pass. */
async function rideIn(db: Db, w: World, m: CarMember, car: number): Promise<Riding["ride"]> {
  const ride: Riding["ride"] = { car, head: m.head, at: AT, approved: { login: "ann", at: AT, via: "github" }, since: AT, settled: [], outside: null, newer: ["new1"], listed: [], asked: [], fullReview: false };
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.item_state").values({ repo: REPO, number: m.number, kind: "pr", state: "waiting", wait_kind: "ci", wait_ref: `batch:${car}`, wait_since: AT, wait_detail: "{}", goal: "merge", merge_riding: JSON.stringify(ride), updated_at: AT }));
  w.ctx.queue = w.ctx.queue.filter((x) => x.item.number !== m.number);
  w.ctx.riding = new Map([[m.number, { ...waiting(m.number), head: m.head, rank: { redMain: false, weight: 0, startedAt: AT }, car, ride }]]);
  return ride;
}
/** The ride the row of PR `n` has. */
const rideOfRow = async (db: Db, n: number): Promise<Riding["ride"]> => {
  const q = queryDb(db);
  return JSON.parse((await q.get(q.k.selectFrom("main.item_state").select("merge_riding").where("number", "=", n)))!.merge_riding!);
};

const noFacts = (over: Partial<RedFacts> = {}): RedFacts => ({ failing: [{ id: "test a", check: "ci" }], knownFlake: false, culprits: "none", belowRunning: false, wrong: [], above: [], ...over });

test("a culprit is ejected and never lands: it leaves the car and the cars above, and the rebuild leaves it out", async () => {
  const db = await migrated();
  try {
    const [red, above] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1), member(2)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(3)], state: "open" },
    ], AT, "test");
    // #2 is still in the queue snapshot when the pass ejects it.
    const w = worldOf(db, [waiting(1), waiting(2), waiting(3)]);
    const train = await loadTrain(db, REPO);
    const facts = noFacts({ culprits: [{ number: 2, head: "head2", car: red!.id, source: "trace", reason: "the error at src/a.rs:3 is in its commit" }] });
    const verdict = decideFailure(red!, failed(), facts, PARAMS);
    assert.equal(verdict.kind, "eject");
    const after = await applyVerdict(w.ctx, train, red!, failed(), facts, verdict, { start: startInto(w), rebuild: REBUILD });

    assert.ok(w.events.some((e) => e.kind === "ejected" && e.item.number === 2));
    assert.ok(!w.events.some((e) => e.kind === "left-car" && e.item.number === 2), "the culprit is not sent back to the queue");
    const inCars = after.cars.flatMap((c) => c.members.map((m) => m.number));
    assert.ok(!inCars.includes(2), "the culprit is in no car that can land");
    assert.ok(![red!.id, above!.id].some((id) => after.cars.some((c) => c.id === id)), "the red car and the car above it ended");
    for (const n of [1, 3]) assert.ok(inCars.includes(n), `#${n} is rebuilt`);
    const rows = await loadEjections(db, REPO);
    assert.deepEqual(rows.map((r) => [r.number, r.outcome]), [[2, null]]);
  } finally {
    await db.close();
  }
});

test("a split stopped before its parts are recorded leaves the red car and the car above as they were, and the next pass splits", async () => {
  const db = await migrated();
  try {
    const [red, above] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1), member(2), member(3), member(4)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(5)], state: "open" },
    ], AT, "test");
    const w = worldOf(db, [1, 2, 3, 4, 5].map(waiting));
    const split = { kind: "split" as const, parts: splitParts(red!.members, 2) };
    // The runner stops while the parts are built: the first part is built, the second part's build never returns.
    let built = 0;
    const stopping: typeof REBUILD.build = async (git, i) => {
      if (built++) throw new Error("the runner stopped");
      return await REBUILD.build(git, i);
    };
    await assert.rejects(applyVerdict(w.ctx, await loadTrain(db, REPO), red!, failed(), noFacts(), split, { rebuild: { ...REBUILD, build: stopping } }));
    const before = await loadTrain(db, REPO);
    assert.deepEqual(before.cars.map((c) => c.id), [red!.id, above!.id], "the red car and the car above are still the train, and no part is recorded");

    await applyVerdict(w.ctx, before, before.cars[0]!, failed(), noFacts(), split, { rebuild: REBUILD });
    const train = await loadTrain(db, REPO);
    assert.equal((await loadCars(db, [red!.id])).get(red!.id)?.state, "split");
    const parts = train.cars.filter((c) => c.splitOf === red!.id);
    assert.ok(parts.length >= 2, "the next pass splits the red car");
    assert.deepEqual(parts.flatMap((c) => c.members.map((m) => m.number)).sort(), [1, 2, 3, 4]);
    assert.ok(!train.cars.some((c) => c.id === above!.id), "the car above ended with the split");
  } finally {
    await db.close();
  }
});

test("a rerun asks only for the runs that did not pass: GitHub refuses a rerun of a skipped run", async () => {
  const db = await migrated();
  try {
    const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" }], AT, "test");
    const run = (runId: number, conclusion: string) => ({ runId, workflow: `w${runId}`, createdAt: AT, startedAt: AT, completedAt: AT, conclusion, cancelled: false });
    const reading: CarCiReading = { ...failed(), runs: [run(7, "failure"), run(8, "skipped"), run(9, "success")] };
    const verdict = decideFailure(car!, reading, noFacts({ knownFlake: true }), PARAMS);
    assert.ok(verdict.kind === "rerun", `decided ${verdict.kind}`);
    assert.ok(verdict.runIds.includes(7), "the failed run is rerun");
    assert.ok(!verdict.runIds.includes(8) && !verdict.runIds.includes(9), "the skipped and the passed run are not");
  } finally {
    await db.close();
  }
});

test("a known flake reruns the failed jobs once, and a second failure after the rerun is not rerun again", async () => {
  const db = await migrated();
  try {
    const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1), member(2)], state: "open" }], AT, "test");
    const w = worldOf(db, [waiting(1), waiting(2)]);
    const facts = noFacts({ knownFlake: true });
    const first = decideFailure(car!, failed(), facts, PARAMS);
    assert.equal(first.kind, "rerun");
    const after = await applyVerdict(w.ctx, await loadTrain(db, REPO), car!, failed(), facts, first, { start: startInto(w) });
    assert.equal(w.reran.length, 1);
    const rerun = after.cars.find((c) => c.id === car!.id)!;
    // The old failure is the rerun's to replace: the car waits; a failure after the rerun gets no second rerun.
    assert.equal(decideFailure(rerun, failed(AT), facts, PARAMS).kind, "wait");
    const again = decideFailure(rerun, failed("2026-12-01T10:40:00.000Z"), facts, PARAMS);
    assert.notEqual(again.kind, "rerun");
  } finally {
    await db.close();
  }
});

test("a K-split keeps the culprit in the first failing part, and the parts below it hold no culprit", () => {
  for (let n = 2; n <= 12; n++) {
    const members = Array.from({ length: n }, (_, i) => member(i + 1));
    for (const k of [2, 3, 4]) {
      const parts = splitParts(members, k);
      assert.ok(parts.length <= k && parts.length >= Math.min(2, n));
      assert.deepEqual(parts.flat().map((m) => m.number), members.map((m) => m.number), "every member once, in order");
      for (const culprit of members) {
        // Stacked parts: part j holds every part up to it, so it fails when the culprit is at or below it.
        const firstFailing = parts.findIndex((_, j) => parts.slice(0, j + 1).flat().some((m) => m.number === culprit.number));
        assert.ok(parts[firstFailing]!.some((m) => m.number === culprit.number));
      }
    }
  }
  const car = { members: [member(1), member(2), member(3), member(4), member(5)], ...RERUN } as unknown as Car;
  const v = decideFailure(car, failed(), noFacts(), PARAMS);
  assert.equal(v.kind, "split");
});

test("an ejection that did not remove the failure sends the PR back to the queue and the rebuilt car splits", async () => {
  const db = await migrated();
  try {
    const [parent] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipP", below: null, root: "main1", members: [member(1), member(2), member(3)], state: "open" }], AT, "test");
    await updateCars(db, REPO, [{ id: parent!.id, at: AT, set: { state: "failed" } }]);
    await recordEjections(db, [{ repo: REPO, number: 2, head: "head2", car: parent!.id, at: AT, source: "model", reason: "named by the model" }]);
    const [rebuilt] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipC", below: null, root: "main1", members: [member(1), member(3)], parentId: parent!.id, state: "open" }], AT, "test");
    const w = worldOf(db, [waiting(1), waiting(3)]);
    w.failing.set("tipP", [{ id: "test a", check: "ci" }]);
    w.failing.set("tipC", [{ id: "test a", check: "ci" }]);
    await updateCars(db, REPO, [{ id: rebuilt!.id, at: AT, set: RERUN }]);

    await handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[rebuilt!.id, failed()]]), { culprit: null, start: startInto(w), newFailuresOf: (ctx, _t, car) => ctx.ci.failing(car) });

    assert.ok(w.events.some((e) => e.kind === "left-car" && e.item.number === 2), "the ejected PR goes back to the queue");
    assert.deepEqual((await loadEjections(db, REPO)).map((r) => [r.number, r.outcome]), [[2, "wrong"]]);
    assert.ok(w.started.some((s) => s.splitOf === rebuilt!.id), "the rebuilt car is handled as having no culprit");
  } finally {
    await db.close();
  }
});

test("of the red cars above the lowest whose jobs GitHub ended, one is rerun a pass, and each in its turn", async () => {
  const db = await migrated();
  try {
    const cars = await openBurst(db, [1, 2, 3].map((n) => ({ repo: REPO, base: n === 1 ? "main1" : `tip${n - 1}`, tip: `tip${n}`, below: null, root: "main1", members: [member(n)], state: "open" as const })), AT, "test");
    const w = worldOf(db, [1, 2, 3].map(waiting));
    const reran: number[] = [];
    w.ctx.ci.rerunFailed = async (car) => { reran.push(car.id); return "started" as const; };
    const readings = new Map([[cars[0]!.id, { ...failed(), at: LATER }], ...cars.slice(1).map((c) => [c.id, setupFailed(false)] as const)]);
    for (const above of [1, 2]) {
      reran.length = 0;
      await handleFailures(w.ctx, await loadTrain(db, REPO), readings, { culprit: null, readLog: async () => null, newFailuresOf: async () => [{ id: "test a", check: "ci" }] });
      assert.deepEqual(reran.filter((id) => id !== cars[0]!.id), [cars[above]!.id]);
    }
  } finally {
    await db.close();
  }
});

test("an ejection is settled by the car that reports, also when the rebuilt car was itself rebuilt before it did", async () => {
  const db = await migrated();
  try {
    const [red, over] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipP", below: null, root: "main1", members: [member(1), member(2)], state: "open" },
      { repo: REPO, base: "tipP", tip: "tipQ", below: null, root: "main1", members: [member(3)], state: "open" },
    ], AT, "test");
    await recordEjections(db, [{ repo: REPO, number: 2, head: "head2", car: red!.id, at: AT, source: "model", reason: "named by the model" }]);
    // The lower car is emptied, so the upper one alone goes on, through two rebuilds.
    const [first] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(3)], parentId: over!.id, state: "open" }], AT, "one");
    const [second] = await openBurst(db, [{ repo: REPO, base: "main2", tip: "tipB", below: null, root: "main2", members: [member(3)], parentId: first!.id, state: "open" }], AT, "two");
    await updateCars(db, REPO, [red!, over!, first!].map((c) => ({ id: c.id, at: AT, set: { state: "superseded" as const } })));
    const w = worldOf(db, [waiting(3)]);
    await settleGreen(w.ctx, await loadTrain(db, REPO), new Map([[second!.id, { ...failed(), state: "green" as const, first: null }]]));
    assert.deepEqual((await loadEjections(db, REPO)).map((r) => [r.number, r.outcome]), [[2, "held"]]);
  } finally {
    await db.close();
  }
});

test("a rebuilt car that goes in red under a green one settles its ejection as held only when it fails another way than before it", async () => {
  for (const [fails, outcome] of [["test a", null], ["test b", "held"]] as const) {
    const db = await migrated();
    try {
      const [parent, upper] = await openBurst(db, [
        { repo: REPO, base: "main1", tip: "tipP", below: null, root: "main1", members: [member(1), member(2)], state: "open" },
        { repo: REPO, base: "tipP", tip: "tipQ", below: null, root: "main1", members: [member(3)], state: "open" },
      ], AT, "test");
      await updateCars(db, REPO, [parent!, upper!].map((c) => ({ id: c.id, at: AT, set: { state: "failed" as const } })));
      await recordEjections(db, [{ repo: REPO, number: 2, head: "head2", car: parent!.id, at: AT, source: "model", reason: "named by the model" }]);
      const [low, top] = await openBurst(db, [
        { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], parentId: parent!.id, state: "open" },
        { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(3)], parentId: upper!.id, state: "open" },
      ], AT, "test");
      const w = worldOf(db, [waiting(1), waiting(3)]);
      w.failing.set("tipP", [{ id: "test a", check: "ci" }]);
      w.failing.set("tipA", [{ id: fails, check: "ci" }]);
      const readings = new Map([[low!.id, failed()], [top!.id, { ...failed(), state: "green" as const, first: null }]]);
      await settleGreen(w.ctx, await loadTrain(db, REPO), readings, new Set([top!.id]), { newFailuresOf: (ctx, _t, car) => ctx.ci.failing(car) });
      assert.deepEqual((await loadEjections(db, REPO)).map((r) => [r.number, r.outcome]), [[2, outcome]], fails);
    } finally {
      await db.close();
    }
  }
});

test("a car whose repin failed is rebuilt without the PRs that moved the pins, and a second failure for the same target asks on one of them", async () => {
  const db = await migrated();
  try {
    const plan = { targets: [{ ecosystem: "cargo", upstream: "libs", slug: "acme/libs", commit: "c".repeat(40), crates: ["libs"] }], movers: [1, 2] };
    for (const failures of [1, 2]) {
      const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: `tip${failures}`, below: null, root: "main1", members: [member(1), member(2), member(3)], state: "checking" }], AT, "test");
      const w = worldOf(db, [waiting(1), waiting(2), waiting(3)]);
      const after = await repinFailed(w.ctx, await loadTrain(db, REPO), 0, car!, { kind: "failed", why: "its lockfile rebuild failed", plan, failures }, REBUILD);
      assert.deepEqual(after.cars.flatMap((c) => c.members.map((m) => m.number)), [3], "the car is rebuilt with the PR that moved no pin");
      for (const n of [1, 2]) {
        const left = w.events.find((e) => e.kind === "left-car" && e.item.number === n);
        assert.ok(left?.kind === "left-car" && left.reason.includes("its lockfile rebuild failed"), `#${n} goes back to the queue with the reason`);
      }
      const asked = w.events.filter((e) => e.kind === "refused" && e.repin);
      assert.deepEqual(asked.map((e) => e.item.number), failures >= 2 ? [1] : [], failures >= 2 ? "the second failure asks once" : "the first failure asks nothing");
      await updateCars(db, REPO, after.cars.map((c) => ({ id: c.id, at: LATER, set: { state: "superseded" } })));
    }
    await insertQuestion(db, {
      item: { repo: REPO, number: 1 }, kind: "cannot", text: "repin", recommendation: [], options: [],
      cause: { kind: "cannot", head: "head1", rule: "repin-failed", detail: repinFailedText(plan, "its lockfile rebuild failed") }, taskId: null, askedAt: AT, inbox: [],
    });
    const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tip3", below: null, root: "main1", members: [member(2), member(3)], state: "checking" }], AT, "test");
    const w = worldOf(db, [waiting(2), waiting(3)]);
    const after = await repinFailed(w.ctx, await loadTrain(db, REPO), 0, car!, { kind: "failed", why: "its lockfile rebuild failed", plan, failures: 3 }, REBUILD);
    assert.ok(!w.events.some((e) => e.kind === "refused"), "while a question about the upstream is open, no other PR is asked");
    assert.ok(w.events.some((e) => e.kind === "left-car" && e.item.number === 2), "the PR that moved the pin still leaves the car");
    assert.deepEqual(after.cars.flatMap((c) => c.members.map((m) => m.number)), [3], "and the rest of the car goes on without waiting for the answer");
  } finally {
    await db.close();
  }
});

test("a failure every car shares, whose job passed on the commit the cars are built on, is the cars' own and waits for no main CI", async () => {
  const db = await migrated();
  try {
    const [low, high] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(2)], state: "open" },
    ], AT, "test");
    loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
    const w = worldOf(db, [waiting(1), waiting(2)]);
    // The log names no test, and the default branch commit ran the job on two runner labels, one still going.
    w.failing.set("tipA", [{ id: "check:gate / lint (ubuntu-24.04)", check: "gate / lint (ubuntu-24.04)" }]);
    w.failing.set("tipB", [{ id: "check:gate / lint (ubuntu-24.04)", check: "gate / lint (ubuntu-24.04)" }]);
    const rootChecks = [
      { name: "gate / lint (ubuntu-24.04)", status: "completed", conclusion: "success" },
      { name: "gate / lint (main-runners)", status: "in_progress", conclusion: null },
    ];
    w.ctx.deps.exec = async (_cmd: string, args: readonly string[]) => (args.some((a) => a.includes("acme/app/commits/main1/check-runs"))
      ? { code: 0, stdout: rootChecks.map((c) => JSON.stringify(c)).join("\n"), stderr: "" }
      : { code: 1, stdout: "", stderr: "" });
    const readings = new Map([[low!.id, failed()], [high!.id, failed()]]);
    const newFailuresOf = async (_ctx: PassCtx, _train: unknown, car: Car): Promise<FailingTest[]> => w.failing.get(car.tip) ?? [];
    await handleFailures(w.ctx, await loadTrain(db, REPO), readings, { culprit: null, start: startInto(w), rebuild: REBUILD, newFailuresOf });
    // The lowest car is handled as its own failure (a car of one reruns once), not sent to wait for the default branch's CI.
    assert.equal(w.reran.length, 1);
    assert.doesNotMatch((await loadTrain(db, REPO)).cars.find((c) => c.id === low!.id)?.summary ?? "", /outside the car/);
  } finally {
    await db.close();
  }
});

/**
 * A red car of #1 and #2 under a running car of #3, whose log names no PR; the core is faked as the reducer applies the triage ask
 * (it starts the ci-fix of the car on the last PR). `end` ends the triage task. The red car's one rerun is used, and it is a stored moved
 * car (`moved`, the default) or not; `waiting` are PRs queued in no car, and `first` PRs the red car holds before #1.
 */
async function triageWorld(dbs: Db[], tag: string, o: { moved?: boolean; waiting?: number[]; first?: number[]; runs?: number; rides?: boolean } = {}) {
  const db = await migrated();
  dbs.push(db);
  loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
  const m = (n: number): CarMember => ({ ...member(n), head: `head${n}${tag}` });
  const q = (n: number): Waiting => ({ ...waiting(n), head: `head${n}${tag}` });
  const [red, above] = await openBurst(db, [
    { repo: REPO, base: "main1", tip: `tip${tag}`, below: null, root: "main1", members: [...(o.first ?? []), 1, 2].map(m), state: "open", moved: o.moved ?? true, firstFailedAt: AT, failedJob: "docs" },
    { repo: REPO, base: `tip${tag}`, tip: `top${tag}`, below: null, root: "main1", members: [m(3)], state: "open" },
  ], AT, "test");
  await updateCars(db, REPO, [{ id: red!.id, at: AT, set: RERUN }]);
  const w = worldOf(db, [1, 2, 3, ...(o.waiting ?? []), ...(o.first ?? [])].map(q));
  if (o.runs !== undefined) w.ctx.params = { ...PARAMS, runs: o.runs };
  // `o.rides`: #1 was pushed to since.
  if (o.rides) {
    await rideIn(db, w, m(1), red!.id);
    w.ctx.queue = w.ctx.queue.map((x) => ({ ...x, rank: { redMain: false, weight: 0, startedAt: AT } }));
  }
  w.failing.set(red!.tip, [{ id: "check:docs", check: "docs" }]);
  // The commit before a tip's last merge.
  w.ctx.git = tipsGit(w.ctx.git);
  const tasks: number[] = [];
  w.ctx.emit = async (e) => {
    w.events.push(e);
    if (e.kind !== "needs-car-fix") return;
    const t = await insertTask(db, { item: e.item, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: e.car, tip: e.tip, base: e.base, prs: e.prs } }, requestedBy: null, headAtStart: e.head }, LATER);
    tasks.push(t.id);
  };
  const asked: number[] = [];
  const culprit = { ask: async () => { asked.push(1); return 1; }, read: async () => ({ state: "waiting" as const }) };
  // A log the trace names no PR in, which the culprit call could read.
  const readLog = async (_c: PassCtx, c: Car) => ({ head: c.tip, checks: [{ name: "docs", conclusion: "failure", runId: 7, steps: [{ job: "docs", step: "build", tail: "docs/scorecard.md is stale" }] }] });
  const opts = { culprit, readLog, start: startInto(w), rebuild: REBUILD, newFailuresOf: async (_c: PassCtx, _t: unknown, c: Car) => w.failing.get(c.tip) ?? [] };
  const running: CarCiReading = { state: "pending", runs: [], first: null, at: LATER, ended: false };
  await handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[red!.id, failed()], [above!.id, running]]), opts);
  const end = (outcome: "pushed" | "nothing-to-do", carTriage: CarTriage) =>
    moveTask(db, tasks[0]!, ["queued"], { state: "done", at: LATER, outcome, result: { summary: carTriage.why, carTriage } });
  return { db, red: red!, above: above!, w, tasks, o: opts, asked, end, running };
}

test("a red car whose log names no PR and whose rerun failed goes to the triage in its place, and the cars above keep running; a clear fix rebuilds it with no ejection, culprits are ejected with no culprit call", async () => {
  const dbs: Db[] = [];
  try {
    const fixed = await triageWorld(dbs, "a");
    const ask = fixed.w.events.find((e) => e.kind === "needs-car-fix");
    assert.ok(ask && ask.item.number === 2 && ask.base === `${fixed.red.tip}~before` && ask.prs.join() === "1,2", "the car's last PR gets the triage, with the car's PRs");
    assert.deepEqual(fixed.w.cancelled, [], "no CI is cancelled");
    assert.deepEqual((await loadTrain(fixed.db, REPO)).cars.map((c) => c.id), [fixed.red.id, fixed.above.id], "both cars keep their place");
    await fixed.end("pushed", { verdict: "fix", culprits: [], why: "the scorecard was stale", ran: "make docs: passed" });
    const after = await handleFailures(fixed.w.ctx, await loadTrain(fixed.db, REPO), new Map([[fixed.red.id, failed()], [fixed.above.id, failed()]]), fixed.o);
    assert.ok(after.train.cars.some((c) => c.parentId === fixed.red.id) && after.train.cars.some((c) => c.parentId === fixed.above.id), "the car and the car above are rebuilt with the fix");
    assert.ok(!fixed.w.events.some((e) => e.kind === "ejected") && !fixed.w.started.length && !fixed.asked.length, "nobody is ejected, nothing split, no culprit call");

    const blamed = await triageWorld(dbs, "b");
    await blamed.end("nothing-to-do", { verdict: "culprits", culprits: [1], why: "#1 breaks the docs build", ran: null });
    await handleFailures(blamed.w.ctx, await loadTrain(blamed.db, REPO), new Map([[blamed.red.id, failed()], [blamed.above.id, failed()]]), blamed.o);
    const out = blamed.w.events.find((e) => e.kind === "ejected");
    assert.ok(out && out.item.number === 1 && out.source === "triage", "the triage's culprit is ejected");
    assert.equal(blamed.asked.length, 0, "the culprit call is not asked once the triage answered");

    // A triage still running when the wait ends is cancelled, and the car goes on as a red car with no triage: the culprit call.
    const late = await triageWorld(dbs, "c");
    await updateCars(late.db, REPO, [{ id: late.above.id, at: AT, set: { summary: `${PAUSED_NOTE} (car)` } }]);
    late.w.ctx.now = new Date(Date.parse(LATER) + 3 * PARAMS.ciMs);
    await handleFailures(late.w.ctx, await loadTrain(late.db, REPO), new Map([[late.red.id, failed()], [late.above.id, failed()]]), late.o);
    assert.ok(late.w.events.some((e) => e.kind === "car-fix-ended" && e.car === late.red.id), "the running triage is cancelled");
    assert.equal(late.asked.length, 1, "the culprit call decides instead");
    assert.ok((await loadTrain(late.db, REPO)).cars.some((c) => c.parentId === late.above.id), "a stored paused car runs again, though the red car below still reads red");
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("a triage's fix for a PR pushed to since brings no rebuild of the car, and a stored paused car above runs again", async () => {
  const dbs: Db[] = [];
  try {
    const t = await triageWorld(dbs, "p");
    const last = t.red.members[1]!;
    // Newer commits of #2 took it out of the queue; the version the fix was made for rides in the car.
    t.w.ctx.queue = t.w.ctx.queue.filter((w) => w.item.number !== last.number);
    t.w.ctx.riding = new Map([[last.number, { ...waiting(last.number), head: last.head, car: t.red.id, ride: {} as Riding["ride"] }]]);
    await t.end("pushed", { verdict: "fix", culprits: [], why: "the scorecard was stale", ran: null });
    await updateCars(t.db, REPO, [{ id: t.above.id, at: AT, set: { summary: `${PAUSED_NOTE} (car)` } }]);
    const out = await handleFailures(t.w.ctx, await loadTrain(t.db, REPO), new Map([[t.red.id, failed()], [t.above.id, failed()]]), t.o);
    assert.ok(out.train.cars.some((c) => c.id === t.red.id), "the red car is not rebuilt with the fix");
    assert.ok(out.train.cars.some((c) => c.parentId === t.above.id), "the paused car above runs its CI again");
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("a split and a rebuild take an approved version along that rides in the car, but into no car that needs a resolution of it or a CI fix", async () => {
  type In = Parameters<typeof REBUILD.build>[1];
  const conflicts = async (git: BatchGit, i: In) => ({ ...await REBUILD.build(git, { ...i, prs: i.prs.filter((p) => p.number !== 1) }), unresolved: i.prs.filter((p) => p.number === 1).map((p) => ({ ...p, base: i.base })) });
  // Where the car fixes kept for a PR were made: #1's own, #2's made with #1's commits, and #2's made without them.
  const own = [1, "main2"] as const, withOne = [2, "main2+1"] as const, without = [2, "main2"] as const;
  for (const [how, build, fixes, stays] of [
    ["split", REBUILD.build, [], true], ["rebuild", REBUILD.build, [], true], ["rebuild", withFixes, [own, withOne], true], ["rebuild", withFixes, [withOne, without], false], ["rebuild", conflicts, [], false],
  ] as const) {
    const db = await migrated();
    try {
      const [red] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1), member(2)], state: "open" }], AT, "test");
      const w = worldOf(db, [waiting(2)]);
      w.ctx.git = tipsGit(w.ctx.git);
      const ride = await rideIn(db, w, member(1), red!.id);
      for (const [number, base] of fixes) await addCarFix(db, REPO, { number, head: `head${number}`, base, tip: "tipA", commit: `fix${number}`, jobs: ["docs"], remote: null, branch: null, car: red!.id, at: AT, taskId: null });
      const train = await loadTrain(db, REPO);
      if (how === "split") await applyVerdict(w.ctx, train, red!, failed(), noFacts(), { kind: "split", parts: splitParts(red!.members, 2) }, { start: startLayers, rebuild: { ...REBUILD, build } });
      else await rebuildFrom(w.ctx, train, 0, "main2", { text: "the default branch moved", cause: "outside" }, { ...REBUILD, build });
      const { cars } = await loadTrain(db, REPO);
      const holds = cars.find((c) => c.members.some((m) => m.number === 1));
      assert.deepEqual(await rideOfRow(db, 1), { ...ride, car: stays ? holds!.id : red!.id }, "only its car changes, in the write that ends the old one");
      assert.equal(!!holds, stays);
      assert.deepEqual(cars.flatMap((c) => c.members.map((m) => m.number)).sort(), stays ? [1, 2] : [2]);
      assert.deepEqual(w.events.flatMap((e) => (e.kind === "left-car" ? [[e.item.number, e.car]] : e.kind === "needs-resolution" ? [[e.item.number, 0]] : [])), stays ? [] : [[1, red!.id]], "it leaves its car, and no resolution is asked for a head the PR moved past");
      assert.ok(w.events.every((e) => e.kind !== "left-car" || /approved version left the merge train/.test(e.reason)));
      assert.equal(w.ctx.riding!.get(1)?.car, holds?.id, "later steps of the pass find it there");
    } finally {
      await db.close();
    }
  }
});

test("a split rebuilds the cars above on its parts, with the approved versions that ride there", async () => {
  const db = await migrated();
  try {
    const [red, above] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1), member(2)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(3), member(4), member(5)], state: "open" },
    ], AT, "test");
    const w = worldOf(db, [waiting(1), waiting(2), waiting(4)]);
    await rideIn(db, w, member(3), above!.id);
    await applyVerdict(w.ctx, await loadTrain(db, REPO), red!, failed(), noFacts(), { kind: "split", parts: splitParts(red!.members, 2) }, { start: startLayers, rebuild: REBUILD });
    const { cars } = await loadTrain(db, REPO);
    assert.deepEqual(cars.map((c) => [c.members.map((m) => m.number), c.splitOf, c.parentId]), [[[1], red!.id, null], [[2], red!.id, null], [[3, 4], null, above!.id]]);
    assert.equal((await rideOfRow(db, 3)).car, cars[2]!.id);
    assert.deepEqual(w.events.flatMap((e) => (e.kind === "left-car" ? [[e.item.number, e.car]] : [])), [[5, above!.id]], "only the PR that left the queue leaves");
  } finally {
    await db.close();
  }
});

test("a rebuilt car held for its repin takes the approved versions that ride in the cars above into it", async () => {
  const db = await migrated();
  try {
    const cars = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(2), member(3)], state: "open" },
    ], AT, "test");
    const w = worldOf(db, [waiting(1), waiting(3)]);
    await rideIn(db, w, member(2), cars[1]!.id);
    await rebuildFrom(w.ctx, await loadTrain(db, REPO), 0, "main2", { text: "the default branch moved", cause: "outside" }, { ...REBUILD, build: async (git, i) => ({ ...await REBUILD.build(git as never, i), held: "its repin waits" }) as never });
    const after = (await loadTrain(db, REPO)).cars;
    assert.deepEqual(after.map((c) => c.members.map((m) => m.number)), [[1, 2]]);
    assert.equal((await rideOfRow(db, 2)).car, after[0]!.id);
    assert.deepEqual(w.events.flatMap((e) => (e.kind === "left-car" ? [e.item.number] : [])), [3], "a queued PR waits for the next car");
  } finally {
    await db.close();
  }
});

test("a split and a rebuild keep an approved version that was pushed to since with the resolution and the CI fix its car holds, and it leaves where a new resolution would be needed", async () => {
  // A builder in which #1 conflicts, and merges only with a resolution.
  const build = async (git: BatchGit, i: Parameters<typeof withFixes>[1] & Pick<Parameters<typeof buildCar>[1], "resolution">) => {
    const via = i.prs.some((p) => p.number === 1) ? await i.resolution(1, "head1", i.base) : null;
    const r = await withFixes(git, via ? i : { ...i, prs: i.prs.filter((p) => p.number !== 1) });
    return { ...r, merged: r.merged.map((m) => ({ ...m, resolved: m.number === 1 })), unresolved: via ? [] : i.prs.filter((p) => p.number === 1).map((p) => ({ ...p, base: i.base })) };
  };
  for (const [how, base, stays] of [["split", "main1", true], ["rebuild", "main2", true], ["rebuild", "main3", false]] as const) {
    const db = await migrated();
    try {
      await addCarFix(db, REPO, { number: 2, head: "head2", base: `${base}+1`, tip: "tipA", commit: "fix2", jobs: ["docs"], remote: null, branch: null, car: 1, at: AT, taskId: null });
      const [fix] = await carFixesAt(db, { repo: REPO, number: 2 }, "head2");
      if (stays) await addResolution(db, { repo: REPO, number: 1, head: "head1" }, { base, commit: "res1", taskId: null, at: AT });
      const [red] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [{ ...member(1), resolved: true }, member(2)], carFixes: [fix!.id], state: "open" }], AT, "test");
      const w = worldOf(db, [waiting(2)]);
      w.ctx.git = tipsGit(w.ctx.git);
      await rideIn(db, w, member(1), red!.id);
      const train = await loadTrain(db, REPO);
      const rebuild = { ...REBUILD, build: build as never };
      if (how === "split") await applyVerdict(w.ctx, train, red!, failed(), noFacts(), { kind: "split", parts: [red!.members] }, { start: startLayers, rebuild });
      else await rebuildFrom(w.ctx, train, 0, base, { text: "the default branch moved", cause: "outside" }, rebuild);
      const [car] = (await loadTrain(db, REPO)).cars;
      assert.deepEqual(car!.members.map((m) => [m.number, m.head, m.resolved]), stays ? [[1, "head1", true], [2, "head2", false]] : [[2, "head2", false]], how);
      assert.deepEqual(car!.carFixes, stays ? [fix!.id] : [], how);
      assert.equal((await rideOfRow(db, 1)).car, stays ? car!.id : red!.id, `${how}: the ride goes along`);
      assert.deepEqual(w.events.filter((e) => e.kind === "left-car" || e.kind === "needs-resolution").map((e) => [e.kind, e.item.number]), stays ? [] : [["left-car", 1]], how);
    } finally {
      await db.close();
    }
  }
});

test("a car whose runs could not be cancelled does not say they are cancelled", async () => {
  const db = await migrated();
  try {
    const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" }], AT, "test");
    const w = worldOf(db, [waiting(1)]);
    w.ctx.ci.cancel = async () => false;
    const going: CarCiReading = { ...failed(), at: "2026-12-01T13:30:00.000Z", runs: [...failed().runs, { runId: 8, workflow: "lint", createdAt: AT, startedAt: AT, completedAt: null, conclusion: null, cancelled: false }] };
    const verdict = decideFailure(car!, going, noFacts(), PARAMS);
    await applyVerdict(w.ctx, await loadTrain(db, REPO), car!, going, noFacts(), verdict);
    const summary = (await loadCars(db, [car!.id])).get(car!.id)!.summary ?? "";
    assert.match(summary, /could not be cancelled/);
    assert.doesNotMatch(summary, /are cancelled/);
    assert.deepEqual(w.reran, [], "no rerun while its runs go on");
  } finally {
    await db.close();
  }
});

test("a red car its triage judges a flake has its failed jobs rerun in place, and the car above keeps its CI", async () => {
  const dbs: Db[] = [];
  try {
    const t = await triageWorld(dbs, "d");
    await t.end("nothing-to-do", { verdict: "flake", culprits: [], why: "the runner ran out of disk", ran: null });
    await handleFailures(t.w.ctx, await loadTrain(t.db, REPO), new Map([[t.red.id, failed()], [t.above.id, failed()]]), t.o);
    assert.equal(t.w.reran.length, 1, "the red car's failed jobs are rerun once");
    const after = await loadTrain(t.db, REPO);
    assert.deepEqual([after.cars.map((c) => c.id), t.w.cancelled], [[t.red.id, t.above.id], []]);
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("a rerun waits for the runs that still go, and cancels them only once they went on past the bound; a later pass then reruns", async () => {
  const db = await migrated();
  try {
    const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" }], AT, "test");
    const w = worldOf(db, [waiting(1)]);
    const going: CarCiReading = { ...failed(), at: "2026-12-01T13:30:00.000Z", runs: [...failed().runs, { runId: 8, workflow: "lint", createdAt: AT, startedAt: AT, completedAt: null, conclusion: null, cancelled: false }] };
    for (const open of [undefined, [8]]) assert.deepEqual(decideFailure(car!, { ...going, at: LATER, ...(open ? { open } : {}) }, noFacts(), PARAMS), { kind: "wait", why: "runs-going" });
    assert.equal(decideFailure(car!, { ...going, at: LATER, open: [] }, noFacts(), PARAMS).kind, "rerun", "a run that can fail nothing more that counts is not waited for");
    const verdict = decideFailure(car!, going, noFacts(), PARAMS);
    assert.equal(verdict.kind, "rerun");
    const after = await applyVerdict(w.ctx, await loadTrain(db, REPO), car!, going, noFacts(), verdict);
    assert.deepEqual(w.cancelled, [car!.id], "the runs still going are cancelled");
    assert.deepEqual(w.reran, [], "no rerun while the cancel goes through");
    const still = after.cars.find((c) => c.id === car!.id)!;
    assert.equal(still.ciReruns, 0, "the rerun is not used up");
    const ended: CarCiReading = { ...going, runs: going.runs.map((r) => ({ ...r, completedAt: r.completedAt ?? LATER, cancelled: r.completedAt === null })) };
    const next = decideFailure(still, ended, noFacts(), PARAMS);
    assert.equal(next.kind, "rerun");
    await applyVerdict(w.ctx, after, still, ended, noFacts(), next);
    assert.equal(w.reran.length, 1, "the next pass reruns them");
  } finally {
    await db.close();
  }
});

test("a red car with a paused member asks no rerun, which could count as used, until the pause lifts", async () => {
  const db = await migrated();
  try {
    const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1), member(2)], state: "open" }], AT, "test");
    const w = worldOf(db, [waiting(2)]);
    const facts = noFacts({ knownFlake: true });
    const verdict = decideFailure(car!, failed(), facts, PARAMS);
    const held = await applyVerdict({ ...w.ctx, paused: new Map([[1, "head1"]]) }, await loadTrain(db, REPO), car!, failed(), facts, verdict, { start: startInto(w) });
    assert.deepEqual(w.reran, [], "no rerun is asked while the pause holds");
    assert.equal(held.cars.find((c) => c.id === car!.id)?.ciReruns, 0, "the rerun is not used up");
    await applyVerdict({ ...w.ctx, queue: [waiting(1), waiting(2)] }, held, car!, failed(), facts, verdict, { start: startInto(w) });
    assert.equal(w.reran.length, 1, "the failed jobs are rerun once the pause lifted");
  } finally {
    await db.close();
  }
});

test("a paused car whose commits cannot be read stays marked as paused, so its CI is started again", async () => {
  const db = await migrated();
  try {
    const [, paused] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(2)], state: "open", summary: `${PAUSED_NOTE} (car)` },
    ], AT, "test");
    const w = worldOf(db, [waiting(1), waiting(2)]);
    w.ctx.git = { ...w.ctx.git, missing: async () => { throw new Error("git cat-file failed: killed by SIGTERM"); } } as unknown as BatchGit;
    const readLog = async () => ({ head: "tipB", checks: [{ name: "ci", conclusion: "failure", runId: 7, steps: [{ job: "test", step: "test", tail: "thread 'a' panicked at src/a.rs:3:5:" }] }] });
    await handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[paused!.id, failed()]]), { culprit: null, readLog, start: startInto(w), rebuild: REBUILD, newFailuresOf: async () => [{ id: "test a", check: "ci" }] });
    assert.ok((await loadCars(db, [paused!.id])).get(paused!.id)!.summary?.startsWith(PAUSED_NOTE));
    assert.deepEqual(w.events, [], "nothing is judged");
  } finally {
    await db.close();
  }
});

/** A red car of `members` whose log names no place, judged `hours` after LATER by a pass whose git `git` stands in for. */
async function unreadWorld(db: Db, members: CarMember[], git: object, tail = "docs are stale") {
  const [red] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members, state: "open" }], AT, "test");
  await updateCars(db, REPO, [{ id: red!.id, at: AT, set: { ...RERUN, fixAt: AT, firstFailedAt: AT } }]);
  loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
  const w = worldOf(db, members.map((m) => waiting(m.number)));
  const asked: number[] = [];
  const culprit: CulpritCalls = { ask: async () => { asked.push(1); return 1; }, read: async () => ({ state: "waiting" as const }) };
  const readLog = async (_c: PassCtx, c: Car) => ({ head: c.tip, checks: [{ name: "ci", conclusion: "failure", runId: 7, steps: [{ job: "test", step: "test", tail }] }] });
  const marks = { version: null, unreadable: {}, single: {} };
  const pass = async (hours: number, reading: CarCiReading = failed()) => (await handleFailures(
    { ...w.ctx, git: { ...w.ctx.git, ...git } as unknown as BatchGit, marks, now: new Date(Date.parse(LATER) + hours * 3_600_000) }, await loadTrain(db, REPO), new Map([[red!.id, reading]]),
    { culprit, readLog, start: startInto(w), rebuild: REBUILD, newFailuresOf: async () => [{ id: "test a", check: "ci" }] })).train.cars.map((c) => c.id);
  return { red: red!, w, asked, pass };
}

test("a car whose commits could not be read, whose CI then went on, waits again when it fails later", async () => {
  const db = await migrated();
  try {
    const t = await unreadWorld(db, [member(1), member(2)], { missing: async (shas: string[]) => { if (shas.includes("head2")) throw new Error("git cat-file failed"); return []; } });
    assert.deepEqual(await t.pass(0), [t.red.id]);
    await t.pass(1, { state: "pending", runs: [], first: null, at: LATER, ended: false });
    assert.deepEqual(await t.pass(20), [t.red.id], "the earlier wait does not count");
  } finally {
    await db.close();
  }
});

test("no model is asked who broke a car while a PR's changes cannot be read: the car is split", async () => {
  for (const git of [
    { missing: async (shas: string[]) => { if (shas.includes("head2")) throw new Error("git cat-file failed"); return []; } },
    { missing: async (shas: string[]) => shas.filter((s) => s === "head2"), fetchCommitChecked: async () => ({ have: false, failed: null }) },
  ]) {
    const db = await migrated();
    try {
      const t = await unreadWorld(db, [member(1), member(2)], git);
      await t.pass(0);
      await t.pass(20);
      assert.equal(t.asked.length, 0);
      assert.deepEqual(t.w.started.map((s) => s.layers.map((l) => l.map((p) => p.number))), [[[1], [2]]]);
    } finally {
      await db.close();
    }
  }
});

/** A red car of one (#2) on a car of #1, under a car of #3; the car below has a reading, so the red car's failure is read. */
async function aloneWorld(db: Db, failing: FailingTest[], log: string | null, rerun: RerunStart = "started") {
  const [below, red, above] = await openBurst(db, [
    { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" },
    { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(2)], state: "open" },
    { repo: REPO, base: "tipB", tip: "tipC", below: null, root: "main1", members: [member(3)], state: "open" },
  ], AT, "test");
  loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
  const w = worldOf(db, [waiting(1), waiting(2), waiting(3)]);
  w.ctx.ci = { ...w.ctx.ci, rerunFailed: async (_car: Car, ids: readonly number[]) => { w.reran.push([...ids]); return rerun; } };
  // The car above fails the same way, which is nothing new against the car below it.
  w.failing.set("tipB", failing);
  // #2 adds the test file the panic names; blame is not available, so the trace goes by the file only it changed.
  w.ctx.git = { ...w.ctx.git, must: async (args: string[]) => (args[0] === "diff" && args.includes("--name-only") && args.some((a) => a.endsWith("head2"))
    ? "crates/paint/src/dissolve_tests.rs\n" : "") } as unknown as BatchGit;
  const asked: number[] = [];
  const culprit = { ask: async () => { asked.push(1); return 1; }, read: async () => ({ state: "waiting" as const }) };
  const readLog = async (_c: PassCtx, c: Car) => (log === null ? null : { head: c.tip, checks: [{ name: "gate / test 4/4", conclusion: "failure", runId: 7, steps: [{ job: "test", step: "test", tail: log }] }] });
  const green: CarCiReading = { state: "green", runs: [], first: null, at: LATER, ended: true };
  const out = await handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[below!.id, green], [red!.id, failed()], [above!.id, failed()]]),
    { culprit, readLog, start: startInto(w), rebuild: REBUILD, newFailuresOf: async (_c, _t, c) => w.failing.get(c.tip) ?? [] });
  return { below: below!, red: red!, above: above!, w, asked, out };
}

test("a red car of one whose failure traces to its PR ejects it at once, with no triage, model read or rerun", async () => {
  const db = await migrated();
  try {
    const failing = [{ id: "cmd::dissolve_tests::keeps_blending", check: "gate / test 4/4" }];
    const t = await aloneWorld(db, failing, "thread 'cmd::dissolve_tests::keeps_blending' (5771) panicked at crates/paint/src/dissolve_tests.rs:112:5:\n");
    const ejected = t.w.events.find((e) => e.kind === "ejected");
    assert.ok(ejected && ejected.item.number === 2 && ejected.source === "trace", "the car's one PR is ejected by the trace");
    assert.ok(!t.w.events.some((e) => e.kind === "needs-car-fix") && !t.asked.length && !t.w.reran.length, "no triage, model read or rerun holds the train");
    assert.ok(t.out.train.cars.some((c) => c.id === t.below.id), "the car below runs on");
    assert.ok(t.out.train.cars.some((c) => c.members.some((m) => m.number === 3) && c.parentId === t.above.id), "the car above is rebuilt without it at once");
  } finally {
    await db.close();
  }
});

test("a red car of one whose failure names no place (a job that timed out) reruns its failed jobs before its PR is ejected", async () => {
  const db = await migrated();
  try {
    const t = await aloneWorld(db, [{ id: "check:gate / test 4/4", check: "gate / test 4/4" }], null);
    assert.equal(t.w.reran.length, 1, "the failed jobs are rerun once");
    assert.ok(!t.w.events.some((e) => e.kind === "ejected" || e.kind === "needs-car-fix") && !t.asked.length, "nobody is ejected and no model is asked");
  } finally {
    await db.close();
  }
  // A rerun that cannot start is the rerun used: the car's one PR is ejected in the same pass instead of the rerun being asked forever.
  const db2 = await migrated();
  try {
    const t = await aloneWorld(db2, [{ id: "check:gate / test 4/4", check: "gate / test 4/4" }], null, "used");
    const ejected = t.w.events.find((e) => e.kind === "ejected");
    assert.ok(ejected && ejected.item.number === 2, "the car's one PR is ejected");
    assert.equal(t.w.reran.length, 1, "the rerun is not asked again");
  } finally {
    await db2.close();
  }
});

test("after an ejection each car is rebuilt with its own other PRs, and the waiting PRs stay out of them", async () => {
  const db = await migrated();
  try {
    const [red] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1), member(2)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(3)], state: "open" },
      { repo: REPO, base: "tipB", tip: "tipC", below: null, root: "main1", members: [member(4)], state: "open" },
    ], AT, "test");
    // #5 was approved while the cars ran and waits in no car.
    const w = worldOf(db, [waiting(1), waiting(2), waiting(3), waiting(4), waiting(5)]);
    const facts = noFacts({ culprits: [{ number: 2, head: "head2", car: red!.id, source: "trace", reason: "the panic at src/a.rs:3 is in its commit" }] });
    const after = await applyVerdict(w.ctx, await loadTrain(db, REPO), red!, failed(), facts, decideFailure(red!, failed(), facts, PARAMS), { start: startInto(w), rebuild: REBUILD });
    assert.deepEqual(after.cars.map((c) => c.members.map((m) => m.number)), [[1], [3], [4]]);
    const ejection = (await loadEjections(db, REPO))[0]!;
    assert.equal(after.cars[0]!.parentId, ejection.car, "the rebuilt red car settles the ejection it came from");
  } finally {
    await db.close();
  }
});

test("a red car of two going to its triage keeps its place, its runs and the cars above", async () => {
  const dbs: Db[] = [];
  try {
    const t = await triageWorld(dbs, "m", { moved: false, waiting: [4] });
    const cars = (await loadTrain(t.db, REPO)).cars;
    assert.deepEqual(cars.map((c) => [c.id, c.members.map((m) => m.number)]), [[t.red.id, [1, 2]], [t.above.id, [3]]]);
    const ask = t.w.events.find((e) => e.kind === "needs-car-fix");
    assert.ok(ask?.kind === "needs-car-fix" && ask.car === t.red.id && ask.tip === t.red.tip && ask.item.number === 2);
    assert.equal(cars[0]!.fixTask, t.tasks[0]);
    assert.deepEqual([t.w.cancelled, t.w.reran, t.w.events.filter((e) => e.kind === "left-car")], [[], [], []]);
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("an approved version that rides in a stored moved car stays with it through its triage: a culprit verdict on it ejects it", async () => {
  const dbs: Db[] = [];
  try {
    const t = await triageWorld(dbs, "k", { moved: false, waiting: [4], rides: true });
    const moved = await moveUp(t.w, t.red);
    assert.deepEqual(moved.members.map((m) => m.number), [1, 2]);
    assert.ok(moved.fixTask !== null && !t.w.events.some((e) => e.kind === "left-car" && e.item.number === 1));
    assert.deepEqual([(await rideOfRow(t.db, 1)).car, t.w.ctx.riding!.get(1)?.car], [moved.id, moved.id], "the ride moved with it");
    assert.equal((await loadBatchMembership(t.db, [{ repo: REPO, number: 1 }])).get(`${REPO}#1`)?.keeps, true, "the item keeps it during the triage");
    await t.end("nothing-to-do", { verdict: "culprits", culprits: [1], why: "x", ran: null });
    t.w.failing.set(moved.tip, [{ id: "check:docs", check: "docs" }]);
    const out = await handleFailures(t.w.ctx, await loadTrain(t.db, REPO), new Map([[moved.id, failed(LATER)]]), t.o);
    assert.deepEqual(out.train.cars.find((c) => c.parentId === moved.id)?.members.map((m) => m.number), [2]);
    const left = t.w.events.filter((e) => (e.kind === "ejected" || e.kind === "left-car") && e.item.number === 1);
    assert.deepEqual(left.map((e) => [e.kind, "car" in e && e.car]), [["ejected", moved.id]]);
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("a CI fix the triage made with an approved version that rides in the car gives way to it: the moved car starts as it is, then goes on as a red car with no fix", async () => {
  const dbs: Db[] = [];
  try {
    const t = await triageWorld(dbs, "k", { moved: false, waiting: [4], rides: true });
    const moved = await moveUp(t.w, t.red);
    // The triage of #2 took it out of the queue until its end, before the moved car's CI started.
    const queue = t.w.ctx.queue;
    await addCarFix(t.db, REPO, { number: 2, head: "head2k", base: `${moved.base}+1`, tip: t.red.tip, commit: "fix1", jobs: ["docs"], remote: null, branch: null, car: t.red.id, at: LATER, taskId: t.tasks[0]! });
    await t.end("pushed", { verdict: "fix", culprits: [], why: "x", ran: null });
    const at = (await loadTrain(t.db, REPO)).cars.length - 1;
    await updateCars(t.db, REPO, [{ id: moved.id, at: LATER, set: { state: "checking", pr: null, prAt: null } }]);
    t.w.ctx.queue = queue.filter((x) => x.item.number !== 2);
    assert.equal((await startPending(t.w.ctx, await loadTrain(t.db, REPO), REBUILD)).cars[at]!.state, "checking", "it waits for #2 to be back");
    t.w.ctx.queue = queue;
    const started = (await startPending(t.w.ctx, await loadTrain(t.db, REPO), REBUILD)).cars[at]!;
    assert.deepEqual([started.id, started.state, started.summary], [moved.id, "open", null], "then it starts as it is");

    // Its CI fails again: it is a red car whose triage gave no fix, with no other triage, and says why.
    const note = `${CAR_FIX_NOTE}; it waits for its triage`;
    await updateCars(t.db, REPO, [{ id: moved.id, at: LATER, set: { state: "open", summary: note } }]);
    t.w.failing.set(moved.tip, [{ id: "check:docs", check: "docs" }]);
    const asks = t.w.events.filter((e) => e.kind === "needs-car-fix").length;
    const below = (await loadTrain(t.db, REPO)).cars[at - 1]!;
    const readings = new Map<number, CarCiReading>([[below.id, { state: "green", runs: [], first: null, at: LATER, ended: true }], [moved.id, failed(LATER)]]);
    const summaries: (string | null)[] = [];
    // The culprit call sees the car as the triage's end left it.
    const ask = async (): Promise<number> => { summaries.push((await loadCars(t.db, [moved.id])).get(moved.id)!.summary); return 1; };
    for (let i = 0; i < 2; i++) await handleFailures(t.w.ctx, await loadTrain(t.db, REPO), readings, { ...t.o, culprit: { ...t.o.culprit, ask } });
    assert.equal(summaries.length, 1, "the culprit call is asked, once");
    assert.match(summaries[0]!, /CI fix from task #\d+ was made with #1, and a car takes no fix while/);
    assert.equal(t.w.events.filter((e) => e.kind === "needs-car-fix").length, asks);
    // Nor does a later rebuild trade the version for the fix, which nothing would take without it.
    const train = await loadTrain(t.db, REPO);
    const after = await rebuildFrom(t.w.ctx, train, train.cars.findIndex((c) => c.id === moved.id), moved.base, { text: "x", cause: "left" }, { ...REBUILD, build: withFixes });
    assert.deepEqual(after.cars.at(-1)!.members.map((m) => m.number), [1, 2]);
    assert.ok(!t.w.events.some((e) => (e.kind === "left-car" || e.kind === "ejected") && e.item.number === 1));
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("the verdict of a moved car's triage is carried out on it: culprits are ejected from it, and a fix rebuilds it", async () => {
  const dbs: Db[] = [];
  try {
    const blamed = await triageWorld(dbs, "v", { moved: false, waiting: [4] });
    const moved = await moveUp(blamed.w, blamed.red);
    await blamed.end("nothing-to-do", { verdict: "culprits", culprits: [1], why: "#1 breaks the docs build", ran: null });
    blamed.w.failing.set(moved.tip, [{ id: "check:docs", check: "docs" }]);
    const out = await handleFailures(blamed.w.ctx, await loadTrain(blamed.db, REPO), new Map([[moved.id, failed(LATER)]]), blamed.o);
    const ejected = blamed.w.events.find((e) => e.kind === "ejected");
    assert.ok(ejected?.kind === "ejected" && ejected.item.number === 1 && ejected.car === moved.id && ejected.source === "triage", "the triage's culprit is ejected from the moved car");
    const rebuilt = out.train.cars.find((c) => c.parentId === moved.id);
    assert.deepEqual(rebuilt?.members.map((m) => m.number), [2]);
    assert.equal(blamed.asked.length, 0, "no culprit call");

    const fixed = await triageWorld(dbs, "f", { moved: false, waiting: [4] });
    const top = await moveUp(fixed.w, fixed.red);
    // The session's fix, kept for #2 onto the commit before its merge in the red car's tip it ran on.
    await addCarFix(fixed.db, REPO, { number: 2, head: "head2f", base: `${fixed.red.tip}~before`, tip: fixed.red.tip, commit: "fix1", jobs: ["docs"], remote: null, branch: null, car: top.id, at: LATER, taskId: fixed.tasks[0]! });
    await moveTask(fixed.db, fixed.tasks[0]!, ["queued"], { state: "done", at: LATER, outcome: "pushed", result: { summary: "fixed", carTriage: { verdict: "fix", culprits: [], why: "stale docs", ran: null }, carFix: { commit: "fix1", tip: fixed.red.tip } } });
    fixed.w.failing.set(top.tip, [{ id: "check:docs", check: "docs" }]);
    const after = await handleFailures(fixed.w.ctx, await loadTrain(fixed.db, REPO), new Map([[top.id, failed(LATER)]]), fixed.o);
    assert.ok(after.train.cars.some((c) => c.parentId === top.id), "the moved car is rebuilt with the fix");
    assert.ok(!fixed.w.events.some((e) => e.kind === "ejected"));
    const fixes = await carFixesAt(fixed.db, { repo: REPO, number: 2 }, "head2f");
    assert.ok(fixes.some((f) => f.commit === "fix1" && f.base === `${top.tip}~before`), "the fix is kept onto the commit before #2's merge in the moved car, where the rebuild looks for it");
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("a moved car's triage culprits are ejected at the next pass, before its fresh CI fails, also when a PR leaving rebuilt it as a plain car first", async () => {
  const dbs: Db[] = [];
  try {
    const t = await triageWorld(dbs, "p", { moved: false, first: [5] });
    const moved = await moveUp(t.w, t.red);
    await t.end("nothing-to-do", { verdict: "culprits", culprits: [1], why: "#1 breaks the docs build", ran: "make docs: failed; without #1: passed" });
    // Before a pass reads the verdict, #2 gets a new head and leaves the queue: the moved car is rebuilt without #2 as leftQueue
    // rebuilds it, as a plain car, with none of its triage.
    const ctx = { ...t.w.ctx, queue: t.w.ctx.queue.filter((w) => w.item.number !== 2) };
    const train = await loadTrain(t.db, REPO);
    await rebuildUnder(ctx, train, train.cars.findIndex((c) => c.id === moved.id), moved.base, { text: "#2 left the merge queue", cause: "left" }, { ...REBUILD, drop: new Set([2]) });
    const plain = (await loadTrain(t.db, REPO)).cars.find((c) => c.members.some((m) => m.number === 1))!;
    assert.ok(plain && !plain.moved && plain.fixTask === null && plain.members.some((m) => m.number === 5));

    const running: CarCiReading = { state: "pending", runs: [], first: null, at: LATER, ended: false };
    const out = await handleFailures(ctx, await loadTrain(t.db, REPO), new Map((await loadTrain(t.db, REPO)).cars.map((c) => [c.id, running])), t.o);
    const ejected = t.w.events.filter((e) => e.kind === "ejected");
    assert.ok(ejected.length === 1 && ejected[0]!.kind === "ejected" && ejected[0]!.item.number === 1 && ejected[0]!.car === plain.id && ejected[0]!.source === "triage", "#1 is ejected from the car it rides in");
    assert.ok(ejected[0]!.kind === "ejected" && ejected[0]!.failing.some((f) => f.id === "check:docs"), "with the failure the triage diagnosed");
    assert.ok(!out.train.cars.some((c) => c.members.some((m) => m.number === 1)), "#1 rides in no car");
    assert.deepEqual(out.train.cars.find((c) => c.parentId === plain.id)?.members.map((m) => m.number), [5], "the car is rebuilt without it");

    // The PR still in the queue snapshot at that head is not ejected twice.
    await handleFailures(ctx, out.train, new Map(out.train.cars.map((c) => [c.id, running])), t.o);
    assert.equal(t.w.events.filter((e) => e.kind === "ejected").length, 1);

    // The car rebuilt without #1 fails the test the triage diagnosed on the red car, though the car #1 was ejected from never failed:
    // the ejection was wrong.
    const rebuilt = out.train.cars.find((c) => c.parentId === plain.id)!;
    t.w.failing.set(rebuilt.tip, [{ id: "check:docs", check: "docs" }]);
    await updateCars(t.db, REPO, [{ id: rebuilt.id, at: AT, set: RERUN }]);
    await handleFailures(ctx, await loadTrain(t.db, REPO), new Map(out.train.cars.map((c) => [c.id, c.id === rebuilt.id ? failed(LATER) : running])), t.o);
    assert.deepEqual((await loadEjections(t.db, REPO)).filter((e) => e.number === 1).map((e) => e.outcome), ["wrong"]);
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("a stored moved car whose triage runs keeps the PR in triage and starts once the triage ended, and a wait that ran out ends the triage of the red car", async () => {
  const db = await migrated();
  try {
    loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
    const [red] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipT", below: null, root: "main1", members: [member(1), member(2)], state: "open", firstFailedAt: AT, fixAt: AT }], AT, "test");
    const task = await insertTask(db, { item: { repo: REPO, number: 2 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: red!.id, tip: "tipT", base: "tipT~before", prs: [1, 2] } }, requestedBy: null, headAtStart: "head2" }, AT);
    await updateCars(db, REPO, [{ id: red!.id, at: AT, set: { fixTask: task.id } }]);
    // #2 is out of the merge queue while its triage runs.
    const w = worldOf(db, [waiting(1)]);
    await updateCars(db, REPO, [{ id: red!.id, at: AT, set: { summary: `${CAR_FIX_NOTE}; it waits` } }]);
    const moved = await moveUp(w, red!);
    assert.deepEqual(moved.members.map((m) => m.number), [1, 2], "the PR in triage stays with its car");
    assert.equal(moved.fixTask, task.id);
    // Its start would be refused (#2 is out of the queue): it is not tried, and the wait note it carries stays as its summary.
    assert.ok(moved.state === "checking" && moved.pr === null && moved.summary?.startsWith(CAR_FIX_NOTE), "the moved car waits to start, with the wait note of the red car");
    assert.equal(moved.firstFailedAt, null);
    assert.ok(!w.events.some((e) => e.kind === "left-car" || e.kind === "car-fix-ended"), "the triage goes on");

    assert.equal(await waitsForTriage(w.ctx, moved, [member(2)]), true, "the moved car does not start while #2 is in triage");
    w.ctx.now = new Date(Date.parse(AT) + 3 * PARAMS.ciMs);
    assert.equal(await waitsForTriage(w.ctx, moved, [member(2)]), true);
    const ended = w.events.find((e) => e.kind === "car-fix-ended");
    assert.ok(ended?.kind === "car-fix-ended" && ended.car === red!.id, "the wait ran out: the triage, asked for the red car, is ended by its car");
    await moveTask(db, task.id, ["queued"], { state: "cancelled", at: LATER });
    assert.equal(await waitsForTriage(w.ctx, moved, [member(2)]), false);
  } finally {
    await db.close();
  }
});

test("a red car waiting for its culprit call keeps its place and the cars above, and goes on without the answer once the wait is over", async () => {
  const db = await migrated();
  try {
    loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
    const [red, above] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipC", below: null, root: "main1", members: [member(1), member(2)], state: "open", culpritCall: 5, firstFailedAt: AT, ...RERUN },
      { repo: REPO, base: "tipC", tip: "topC", below: null, root: "main1", members: [member(3)], state: "open" },
    ], AT, "test");
    const w = worldOf(db, [waiting(1), waiting(2), waiting(3), waiting(4)]);
    w.failing.set("tipC", [{ id: "check:docs", check: "docs" }]);
    const culprit = { ask: async () => 6, read: async () => ({ state: "waiting" as const }) };
    const readLog = async (_c: PassCtx, c: Car) => ({ head: c.tip, checks: [{ name: "docs", conclusion: "failure", runId: 7, steps: [{ job: "docs", step: "build", tail: "stale" }] }] });
    const o = { culprit, readLog, start: startInto(w), rebuild: REBUILD, newFailuresOf: async (_c: PassCtx, _t: unknown, c: Car) => w.failing.get(c.tip) ?? [] };
    const pass = async (at: string) => handleFailures(w.ctx, await loadTrain(db, REPO), new Map<number, CarCiReading>([[red!.id, { ...failed(), at }], [above!.id, pendingReading()]]), o);
    const out = await pass(LATER);
    assert.deepEqual(out.train.cars.map((c) => c.id), [red!.id, above!.id]);
    assert.match((await loadTrain(db, REPO)).cars[0]!.summary ?? "", /model read of the failure/);
    assert.ok(!w.events.some((e) => e.kind === "needs-car-fix"), "no triage is asked of it");
    await pass("2026-12-02T10:00:00.000Z");
    assert.ok(w.started.some((x) => x.splitOf === red!.id), "it is split");
  } finally {
    await db.close();
  }
});

test("a moved car's culprit call is read against the PRs it was asked about: its own culprit is ejected, one packed below it is left to its car", async () => {
  const db = await migrated();
  try {
    loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
    const [red, above] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipC", below: null, root: "main1", members: [member(1), member(2)], state: "open", firstFailedAt: AT, ...RERUN },
      { repo: REPO, base: "tipC", tip: "topC", below: null, root: "main1", members: [member(3)], state: "open", firstFailedAt: AT },
    ], AT, "test");
    // #2 had its triage at this head before (for an earlier car), so the culprit call is asked instead.
    await insertTask(db, { item: { repo: REPO, number: 2 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: red!.id + 100, tip: "tipOld", base: "tipOld~before", prs: [1, 2] } }, requestedBy: null, headAtStart: "head2" }, AT);
    const w = worldOf(db, [waiting(1), waiting(2), waiting(3), waiting(4)]);
    w.failing.set("tipC", [{ id: "check:docs", check: "docs" }]);
    w.failing.set("topC", [{ id: "check:docs", check: "docs" }]);
    const asks: CulpritAsk[] = [];
    let answered = false;
    const reply = JSON.stringify({ suspects: [{ number: 1, confidence: 0.9, why: "breaks the docs" }, { number: 3, confidence: 0.9, why: "breaks the docs too" }], flake: null });
    const culprit: CulpritCalls = {
      ask: async (_db, ask) => { asks.push(ask); return 5; },
      asked: async () => asks[0]?.prs.map((p) => p.number) ?? null,
      read: async (_db, _id, members) => (answered ? { state: "done", answer: parseCulpritReply(reply, members) ?? null } : { state: "waiting" }),
    };
    const readLog = async (_c: PassCtx, c: Car) => ({ head: c.tip, checks: [{ name: "docs", conclusion: "failure", runId: 7, steps: [{ job: "docs", step: "build", tail: "stale" }] }] });
    const o = { culprit, readLog, start: startInto(w), rebuild: REBUILD, newFailuresOf: async (_c: PassCtx, _t: unknown, c: Car) => w.failing.get(c.tip) ?? [] };
    const out = await handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[red!.id, failed()], [above!.id, failed()]]), o);
    assert.deepEqual(asks[0]?.prs.map((p) => p.number).sort(), [1, 2, 3], "the call is asked over the red car and the failed car above it");
    const kept = (await loadTrain(db, REPO)).cars[0]!;
    assert.deepEqual([out.train.cars[0]!.id, kept.culpritCall], [kept.id, 5]);
    const moved = await moveUp(w, kept);
    const train = await loadTrain(db, REPO);
    assert.equal(moved.culpritCall, 5, "a stored moved car has its culprit call");
    const packed = train.cars.find((c) => c.members.some((m) => m.number === 3));
    assert.ok(packed && packed.id !== moved.id, "the PR of the car above is packed below the moved car");

    // The moved car fails again once the call answered, naming a PR of its own and the one now packed below it.
    answered = true;
    w.failing.set(moved.tip, [{ id: "check:docs", check: "docs" }]);
    const green: CarCiReading = { state: "green", runs: [], first: null, at: LATER, ended: true };
    const again = await handleFailures(w.ctx, train, new Map([[packed.id, green], [moved.id, failed(LATER)]]), o);
    const ejected = w.events.filter((e) => e.kind === "ejected");
    assert.ok(ejected.some((e) => e.kind === "ejected" && e.item.number === 1 && e.car === moved.id && e.source === "model"), "the moved car's culprit is ejected");
    assert.ok(!ejected.some((e) => e.kind === "ejected" && e.item.number === 3), "the PR packed below is left to its own car");
    assert.ok(again.train.cars.some((c) => c.id === packed.id), "the car holding it runs on");
    assert.ok(!w.started.some((s) => s.splitOf === moved.id), "the moved car is not split as having no culprit");
  } finally {
    await db.close();
  }
});

const pendingReading = (): CarCiReading => ({ state: "pending", runs: [], first: null, at: LATER, ended: false });

/**
 * A car of #1 whose CI still runs, a red car of #2 and #3 on it, and a car of #4 above; #5 waits in no car. The red car's failure is
 * read against the car below (redmain.ts carBaseline), so it is unread while that car runs.
 */
async function belowRunningWorld(db: Db) {
  loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
  const [below, red, above] = await openBurst(db, [
    { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" },
    { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(2), member(3)], state: "open", firstFailedAt: AT },
    { repo: REPO, base: "tipB", tip: "tipC", below: null, root: "main1", members: [member(4)], state: "open" },
  ], AT, "test");
  const w = worldOf(db, [waiting(1), waiting(2), waiting(3), waiting(4), waiting(5)]);
  const o = { culprit: null, readLog: async () => null, start: startInto(w), rebuild: REBUILD };
  return { below: below!, red: red!, above: above!, w, o };
}

const CHANGED = { id: "paint::blend::keeps_alpha", check: "test" };
const FLAKY = { id: "paint::timer::ticks_in_time", check: "test" };

test("a red car of two whose car below still runs is not moved, and the cars above keep their CI", async () => {
  const db = await migrated();
  try {
    const t = await belowRunningWorld(db);
    t.w.failing.set(t.red.tip, [CHANGED, FLAKY]);
    const readings = new Map([[t.below.id, pendingReading()], [t.red.id, failed()], [t.above.id, pendingReading()]]);
    const out = await handleFailures(t.w.ctx, await loadTrain(db, REPO), readings, t.o);
    assert.ok(!out.train.cars.some((c) => c.parentId === t.red.id), "the red car is not moved");
    assert.deepEqual(out.train.cars.map((c) => c.id), [t.below.id, t.red.id, t.above.id], "every car stays where it was");
    assert.deepEqual(t.w.cancelled, [], "no car's CI is cancelled");
    assert.ok(!t.w.events.some((e) => e.kind === "left-car"), "no PR leaves its car");
  } finally {
    await db.close();
  }
});

test("once the car below ended green, a known flake of the red car only reruns its failed jobs, and the cars above keep their CI", async () => {
  const db = await migrated();
  try {
    const t = await belowRunningWorld(db);
    await recordFlakes(db, [{ repo: REPO, head: "elsewhere", seen: [{ entry: FLAKY.id, check: FLAKY.check }] }], AT, "2026-01-01T00:00:00.000Z");
    t.w.failing.set(t.red.tip, [FLAKY]);
    const greenReading: CarCiReading = { state: "green", runs: [], first: null, at: LATER, ended: true };
    const readings = new Map([[t.below.id, greenReading], [t.red.id, failed()], [t.above.id, pendingReading()]]);
    const out = await handleFailures(t.w.ctx, await loadTrain(db, REPO), readings, t.o);
    assert.deepEqual(t.w.reran, [[7]], "the failed run is rerun once");
    assert.ok(!out.train.cars.some((c) => c.parentId === t.red.id), "the red car is not moved");
    assert.deepEqual(out.train.cars.map((c) => c.id), [t.below.id, t.red.id, t.above.id], "no car is moved or rebuilt");
    assert.deepEqual(t.w.cancelled, [], "the car above keeps its CI");
    assert.ok(!t.w.events.some((e) => e.kind === "left-car"), "no PR leaves its car");
  } finally {
    await db.close();
  }
});

const SETUP: FailingTest = { id: "check:build", check: "build" };
const SUMMARY: FailingTest = { id: "check:gate", check: "gate" };
/** A red reading whose `build` failed in its setup and whose `gate` only reports it; `going`: another run has not ended. */
const setupFailed = (going: boolean, other: string[] = [], at = AT): CarCiReading => {
  const base = { ...failed(at), at: at === AT ? LATER : at };
  return { ...base, ended: !going, infra: { setup: ["build", "gate"], stopped: [], other }, runs: [...base.runs, { runId: 8, workflow: "windows", createdAt: AT, startedAt: AT, completedAt: going ? null : at, conclusion: going ? null : "success", cancelled: false }] };
};
const greenBelow: CarCiReading = { state: "green", runs: [], first: null, at: LATER, ended: true };
/** belowRunningWorld, whose red car's jobs passed on the commit the cars are built on: a failure it is decided on goes to the triage. */
async function setupWorld(db: Db) {
  const t = await belowRunningWorld(db);
  const passed = ["build", "gate", "test"].map((name) => JSON.stringify({ name, status: "completed", conclusion: "success" })).join("\n");
  t.w.ctx.deps.exec = async (_cmd, args) => (args.some((x) => x.includes("/commits/main1/check-runs")) ? { code: 0, stdout: passed, stderr: "" } : { code: 1, stdout: "", stderr: "" });
  t.w.ctx.git = tipsGit(t.w.ctx.git);
  return t;
}

test("a red car whose only new failure is a job's setup stays in place until its runs ended and reruns its failed jobs, again after a while; past the last period only while the job fails so outside the train too, else a PR of it may have broken the setup", async () => {
  const db = await migrated();
  try {
    const t = await setupWorld(db);
    const order = [t.below.id, t.red.id, t.above.id];
    const pass = async (red: CarCiReading) => handleFailures(t.w.ctx, await loadTrain(db, REPO), new Map([[t.below.id, greenBelow], [t.red.id, red], [t.above.id, pendingReading()]]), t.o);
    t.w.failing.set(t.red.tip, [SETUP]);
    const waits = await pass(setupFailed(true));
    assert.deepEqual(waits.train.cars.map((c) => c.id), order, "every car stays while a run still goes");
    assert.deepEqual([t.w.reran, t.w.cancelled], [[], []], "nothing is rerun or cancelled yet");

    t.w.failing.set(t.red.tip, [SETUP, SUMMARY]);
    const reruns = await pass(setupFailed(false));
    assert.deepEqual(t.w.reran, [[7]], "the failed run is rerun once every run ended");
    assert.deepEqual(reruns.train.cars.map((c) => c.id), order, "every car stays where it was");
    assert.deepEqual(t.w.cancelled, [], "the cars above keep their CI");
    assert.ok(!t.w.events.length, "no PR is ejected, triaged or leaves its car");

    const again = setupFailed(false, [], "2026-12-01T10:40:00.000Z");
    await pass(again);
    assert.equal(t.w.reran.length, 1, "not at once a second time");
    // The reruns are used up. Another PR's head that failed the job lately shows an outage.
    const late = { ...again, at: "2026-12-01T12:40:00.000Z" };
    const broken = (headSha: string, readAt: string) => savePrHeadFailures(db, { repo: REPO, headSha, state: "read", keys: { build: { steps: [], tests: [], summary: null, bad: null, runId: 1, signals: { infra: true, build: false, places: [] } } }, reason: null, readAt });
    const used = () => updateCars(db, REPO, [{ id: t.red.id, at: AT, set: { ciReruns: 0, infraReruns: 5, ciRerunAt: LATER } }]);
    const carNow = async () => (await loadCars(db, [t.red.id])).get(t.red.id)!;
    const counts = async () => { const c = await carNow(); return [c.ciReruns, c.infraReruns]; };
    await used();
    await broken("elsewhere", "2026-12-01T12:00:00.000Z");
    await pass({ ...late, at: "2026-12-01T10:50:00.000Z" });
    assert.match((await carNow()).summary ?? "", /outside the merge train/);
    await pass(late);
    assert.deepEqual(await counts(), [0, 6], "an outage goes on being waited out");

    // One from long ago shows none, nor does the head of one of the car's own PRs, which may be what broke the setup.
    await used();
    await broken("elsewhere", "2026-12-01T09:00:00.000Z");
    await broken("head2", "2026-12-01T12:00:00.000Z");
    await pass(late);
    assert.deepEqual([await counts(), t.w.events.length], [[1, 5], 0], "it gets the one rerun of any failure");
    await updateCars(db, REPO, [{ id: t.red.id, at: AT, set: { ciRerunAt: "2026-12-01T12:40:00.000Z" } }]);
    await pass(setupFailed(false, [], "2026-12-01T14:40:00.000Z"));
    assert.ok(t.w.events.some((e) => e.kind === "needs-car-fix"), "then its triage");
  } finally {
    await db.close();
  }
});

test("a setup failure beside a real one is rerun in place once as any untraced failure, then goes to the triage; a stopped job, which a hanging change also gives, does so after its reruns", async () => {
  const stopped: CarCiReading = { ...setupFailed(false), infra: { setup: [], stopped: ["build"], other: [] } };
  for (const [failing, first, infraReruns] of [[[SETUP, CHANGED], setupFailed(false, ["test"]), 0], [[SETUP], stopped, 1]] as const) {
    const db = await migrated();
    try {
      const t = await setupWorld(db);
      await updateCars(db, REPO, [{ id: t.red.id, at: AT, set: { infraReruns } }]);
      t.w.failing.set(t.red.tip, [...failing]);
      const pass = async (red: CarCiReading) => handleFailures(t.w.ctx, await loadTrain(db, REPO), new Map([[t.below.id, greenBelow], [t.red.id, red], [t.above.id, pendingReading()]]), t.o);
      await pass(first);
      assert.deepEqual([t.w.reran, t.w.events.length], [[[7]], 0], "rerun in place first");
      const at = "2026-12-01T10:40:00.000Z";
      await pass({ ...first, at, first: { ...first.first!, at }, runs: first.runs.map((r) => ({ ...r, completedAt: at })) });
      assert.equal(t.w.reran.length, 1);
      assert.ok(t.w.events.some((e) => e.kind === "needs-car-fix"), "the failure goes to the triage");
    } finally {
      await db.close();
    }
  }
});

test("culprits are ejected together once every run ended, and a log that could not be read is read again by the next pass", async () => {
  const db = await migrated();
  try {
    const t = await setupWorld(db);
    t.w.failing.set(t.red.tip, [CHANGED]);
    // #2 and #4 change one file each, the panics' files; blame is not available. #3 changes neither.
    await updateCars(db, REPO, [{ id: t.above.id, at: AT, set: { state: "superseded" } }]);
    const [top] = await openBurst(db, [{ repo: REPO, base: t.red.tip, tip: "tipD", below: t.red.id, root: "main1", members: [member(4), member(5), member(6)], state: "open" }], AT, "top");
    t.w.ctx.queue = [1, 2, 3, 4, 5, 6].map(waiting);
    t.w.failing.set(top!.tip, [CHANGED]);
    t.w.ctx.git = { ...t.w.ctx.git, must: async (args: string[]) => (args[0] !== "diff" ? "" : args.some((a) => a.endsWith("head4")) ? "src/a.rs\n" : args.some((a) => a.endsWith("head5")) ? "src/b.rs\n" : "") } as unknown as BatchGit;
    let reads = 0;
    const readLog = async (_c: PassCtx, c: Car) => (reads++ ? { head: c.tip, checks: [{ name: "test", conclusion: "failure", runId: 7, steps: [{ job: "test", step: "test", tail: "thread 'a' panicked at src/a.rs:3:5:\nthread 'b' panicked at src/b.rs:3:5:\n" }] }] } : "unread" as const);
    const pass = async (red: CarCiReading) => handleFailures(t.w.ctx, await loadTrain(db, REPO), new Map([[t.below.id, greenBelow], [t.red.id, greenBelow], [top!.id, red]]), { ...t.o, readLog });
    const going: CarCiReading = { ...failed(), at: LATER, open: [8] };
    await pass(going);
    assert.deepEqual([reads, t.w.events.length], [0, 0], "nothing is judged while a run could name another");
    await pass({ ...going, at: "2026-12-01T10:05:00.000Z", open: [] });
    assert.deepEqual([reads, t.w.reran.length, t.w.events.length], [1, 0, 0], "an unread log is no failure that names nobody");
    const out = await pass({ ...going, open: [] });
    assert.deepEqual(t.w.events.flatMap((e) => (e.kind === "ejected" ? [e.item.number] : [])), [4, 5]);
    assert.deepEqual(out.train.cars.map((c) => c.members.map((m) => m.number)), [[1], [2, 3], [6]]);
  } finally {
    await db.close();
  }
});

test("a car whose failure log stays unread is judged without it after a while", async () => {
  const db = await migrated();
  try {
    const t = await setupWorld(db);
    t.w.failing.set(t.red.tip, [CHANGED]);
    const pass = async (at: string) => handleFailures(t.w.ctx, await loadTrain(db, REPO), new Map([[t.below.id, greenBelow], [t.red.id, { ...failed(), at }], [t.above.id, pendingReading()]]), { ...t.o, readLog: async () => "unread" as const });
    await pass(new Date(Date.parse(AT) + CAR_LOG_READ_MS - 60_000).toISOString());
    assert.deepEqual(t.w.reran, []);
    await pass(new Date(Date.parse(AT) + CAR_LOG_READ_MS + 60_000).toISOString());
    assert.deepEqual(t.w.reran, [[7]], "its failed jobs are rerun as those of any untraced failure");
  } finally {
    await db.close();
  }
});

test("a job that ended with a network error in its log and none in the code is rerun as GitHub's own failure, not as the car's one rerun", async () => {
  const NETWORK = "warning: spurious network error (2 tries remaining): Could not resolve host: index.crates.io\n";
  for (const [tail, infra] of [[NETWORK, true], [`${NETWORK}error[E0425]: cannot find value \`x\`\n`, false]] as const) {
    const db = await migrated();
    try {
      const t = await setupWorld(db);
      t.w.failing.set(t.red.tip, [{ id: "check:unit", check: "unit" }]);
      const keys = headFailures({ head: t.red.tip, checks: [{ name: "unit", conclusion: "failure", runId: 7, steps: [{ job: "unit", step: "test", tail }] }] });
      await savePrHeadFailures(db, { repo: REPO, headSha: t.red.tip, state: "read", keys, reason: null, readAt: AT });
      const out = await handleFailures(t.w.ctx, await loadTrain(db, REPO), new Map([[t.below.id, greenBelow], [t.red.id, { ...failed(), at: LATER }], [t.above.id, pendingReading()]]), t.o);
      const red = out.train.cars.find((c) => c.id === t.red.id)!;
      assert.deepEqual([t.w.reran, red.infraReruns, red.ciReruns], [[[7]], infra ? 1 : 0, infra ? 0 : 1], tail);
    } finally {
      await db.close();
    }
  }
});

test("a run a rerun was asked for that never started again is asked for again, also when another one runs, and past the bound the car is handled without it", () => {
  const at = (minute: number) => new Date(Date.parse(LATER) + minute * 60_000).toISOString();
  const car = { members: [member(1), member(2)], ...RERUN, ciRerunAt: LATER, rerunRefusedAt: null, infraReruns: 0, firstFailedAt: null } as unknown as Car;
  const reading = (minute: number): CarCiReading => ({ ...failed(), at: at(minute), runs: [...failed().runs, { runId: 8, workflow: "lint", createdAt: AT, startedAt: LATER, completedAt: null, conclusion: null, cancelled: false }] });
  assert.deepEqual(decideFailure(car, reading(1), noFacts(), PARAMS), { kind: "wait", why: "rerun-running" });
  assert.deepEqual(decideFailure(car, reading(6), noFacts(), PARAMS), { kind: "rerun", why: "rest", runIds: [7] });
  const refused = { ...car, rerunRefusedAt: at(6) };
  assert.deepEqual(decideFailure(refused, reading(20), noFacts(), PARAMS), { kind: "rerun", why: "rest", runIds: [7] });
  assert.deepEqual(decideFailure(refused, reading(40), noFacts(), PARAMS), { kind: "wait", why: "rerun-running" });
});

test("a red car built on a car that landed is read against that car, also once rebuilt, and the default branch's own reading comes first", async () => {
  const db = await migrated();
  try {
    const t = await belowRunningWorld(db);
    await updateCars(db, REPO, [{ id: t.below.id, at: AT, set: { state: "merged" } }]);
    const checked = (conclusion: string) => recordCars(db, REPO, [{ car: t.below.id, runs: [], checks: [{ name: "test", role: "other", status: "completed", conclusion, startedAt: AT, completedAt: AT, url: null }] }]);
    const baseline = async () => (await carBaseline(t.w.ctx, await loadTrain(db, REPO), { ...t.red, below: null })).failing;
    t.w.failing.set(t.below.tip, [FLAKY]);
    await checked("success");
    assert.deepEqual(await baseline(), [], "the landed car's checks passed");
    await checked("failure");
    assert.deepEqual(await baseline(), [FLAKY], "it landed with a failure the default branch had");
    await queryDb(db).run(queryDb(db).k.insertInto("main_ci").values({ repo: REPO, head_sha: t.below.tip, branch: "main", state: "green", failing: "[]", checks: "[]", committed_at: AT, headline: null, first_seen_at: AT, state_changed_at: AT, updated_at: AT }));
    assert.deepEqual(await baseline(), [], "the branch's own reading of the commit comes first");
  } finally {
    await db.close();
  }
});

test("a red-main PR whose car still fails what it is to repair is ejected after one rerun, though the default branch fails the same", async () => {
  const db = await migrated();
  try {
    const target: FailingTest = { id: "t1", check: "gate", location: "src/other.ts:3" };
    const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tip1", below: null, root: "main1", members: [member(1)], state: "open" }], AT, "test");
    await queryDb(db).run(queryDb(db).k.insertInto("main_ci").values({ repo: REPO, head_sha: "main1", branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: AT, headline: null, first_seen_at: AT, state_changed_at: AT, updated_at: AT }));
    await saveMainFailures(db, { repo: REPO, headSha: "main1", state: "read", keys: { gate: { steps: [], tests: ["t1"], summary: null, bad: null, runId: 1 } }, reason: null, readAt: AT });
    const w = worldOf(db, [{ ...waiting(1), redMain: [target] }]);
    w.failing.set("tip1", [target]);
    const pass = async (reading: CarCiReading) => handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[car!.id, reading]]), { culprit: null, readLog: async () => null, start: startInto(w), rebuild: REBUILD });
    await pass(failed());
    assert.deepEqual([w.reran.length, w.events.filter((e) => e.kind === "ejected").length], [1, 0]);
    await pass(failed("2026-12-01T10:40:00.000Z"));
    assert.deepEqual(w.events.flatMap((e) => (e.kind === "ejected" ? [e.item.number] : [])), [1]);
    assert.deepEqual([w.reran.length, (await loadTrain(db, REPO)).cars.length], [1, 0]);
  } finally {
    await db.close();
  }
});

test("a read new failure with a lower car still running is rerun in place, then waits for that car", async () => {
  const db = await migrated();
  try {
    loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
    // The bottom car still runs; the car right under the red car is green, so the red car's failure is read against it.
    const [bottom, green, red, above] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(2)], state: "open" },
      { repo: REPO, base: "tipB", tip: "tipC", below: null, root: "main1", members: [member(3), member(4)], state: "open", firstFailedAt: AT },
      { repo: REPO, base: "tipC", tip: "tipD", below: null, root: "main1", members: [member(5)], state: "open" },
    ], AT, "test");
    const w = worldOf(db, [1, 2, 3, 4, 5, 6].map(waiting));
    w.failing.set("tipC", [CHANGED]);
    const pass = async (reading: CarCiReading) => handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[bottom!.id, pendingReading()], [green!.id, greenBelow], [red!.id, reading], [above!.id, pendingReading()]]), { culprit: null, readLog: async () => null, start: startInto(w), rebuild: REBUILD });
    await pass(failed());
    const out = await pass(failed("2026-12-01T10:40:00.000Z"));
    assert.equal(w.reran.length, 1);
    assert.deepEqual(out.train.cars.map((c) => c.id), [bottom!.id, green!.id, red!.id, above!.id]);
    assert.deepEqual([w.events, w.cancelled, w.started], [[], [], []]);
  } finally {
    await db.close();
  }
});

/** A stored moved car of #1 and #2 whose triage on #2 runs (#2 is out of the merge queue), on a car of #4. */
async function movedInTriageWorld(db: Db) {
  loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
  const [red] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipT", below: null, root: "main1", members: [member(1), member(2)], state: "open", firstFailedAt: AT, fixAt: AT }], AT, "test");
  const task = await insertTask(db, { item: { repo: REPO, number: 2 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: red!.id, tip: "tipT", base: "tipT~before", prs: [1, 2] } }, requestedBy: null, headAtStart: "head2" }, AT);
  await updateCars(db, REPO, [{ id: red!.id, at: AT, set: { fixTask: task.id } }]);
  const w = worldOf(db, [waiting(1), waiting(4)]);
  w.ctx.git = tipsGit(w.ctx.git);
  w.failing.set("tipT", [{ id: "check:docs", check: "docs" }]);
  const moved = await moveUp(w, red!);
  const out = { train: await loadTrain(db, REPO) };
  return { red: red!, task, w, out, moved };
}

test("a rebuild that passes through a moved car whose PR is out of the queue ends the triage asked for its red car", async () => {
  const db = await migrated();
  try {
    const t = await movedInTriageWorld(db);
    const idx = t.out.train.cars.findIndex((c) => c.id === t.moved.id);
    await rebuildFrom(t.w.ctx, t.out.train, idx, t.moved.base, { text: "an outside push", cause: "outside" }, REBUILD);
    const left = t.w.events.find((e) => e.kind === "left-car" && e.item.number === 2);
    assert.ok(left?.kind === "left-car" && left.car === t.moved.id);
    const ended = t.w.events.find((e) => e.kind === "car-fix-ended");
    assert.ok(ended?.kind === "car-fix-ended" && ended.car === t.red.id && ended.item.number === 2, "the session is ended by the car it was asked for");
  } finally {
    await db.close();
  }
});

test("a moved car keeps waiting while its ended triage's PR is not back in the queue, and is rebuilt with the fix once it is", async () => {
  const db = await migrated();
  try {
    const t = await movedInTriageWorld(db);
    const idx = t.out.train.cars.findIndex((c) => c.id === t.moved.id);
    await addCarFix(db, REPO, { number: 2, head: "head2", base: "tipT~before", tip: "tipT", commit: "fix1", jobs: ["docs"], remote: null, branch: null, car: t.red.id, at: LATER, taskId: t.task.id });
    await moveTask(db, t.task.id, ["queued"], { state: "done", at: LATER, outcome: "pushed", result: { summary: "fixed", carTriage: { verdict: "fix", culprits: [], why: "stale docs", ran: null }, carFix: { commit: "fix1", tip: "tipT" } } });
    assert.equal(await waitsForTriage(t.w.ctx, t.moved, [member(2)]), true, "the PR is not back in the queue yet: it is not dropped from the car");
    assert.equal(await rebuildWithTriageFix(t.w.ctx, t.out.train, idx, t.moved, REBUILD), null, "nothing to rebuild before the PR is back");

    t.w.ctx.queue = [...t.w.ctx.queue, waiting(2)];
    const after = await rebuildWithTriageFix(t.w.ctx, t.out.train, idx, t.moved, REBUILD);
    const rebuilt = after?.cars.find((c) => c.parentId === t.moved.id);
    assert.deepEqual(rebuilt?.members.map((m) => m.number), [1, 2], "the moved car is rebuilt before its CI starts");
    const fixes = await carFixesAt(db, { repo: REPO, number: 2 }, "head2");
    assert.ok(fixes.some((f) => f.commit === "fix1" && f.base === `${t.moved.tip}~before`), "the fix is kept where the rebuild looks for it");
  } finally {
    await db.close();
  }
});

test("a moved car rebuilt after a fix that cannot be recorded onto it says so, and does not claim the fix is in", async () => {
  const dbs: Db[] = [];
  try {
    const t = await triageWorld(dbs, "g", { moved: false, waiting: [4] });
    const top = await moveUp(t.w, t.red);
    await moveTask(t.db, t.tasks[0]!, ["queued"], { state: "done", at: LATER, outcome: "pushed", result: { summary: "fixed", carTriage: { verdict: "fix", culprits: [], why: "stale docs", ran: null }, carFix: { commit: "lost", tip: t.red.tip } } });
    t.w.failing.set(top.tip, [{ id: "check:docs", check: "docs" }]);
    await handleFailures(t.w.ctx, await loadTrain(t.db, REPO), new Map([[top.id, failed(LATER)]]), t.o);
    const summary = (await loadCars(t.db, [top.id])).get(top.id)?.summary ?? "";
    assert.match(summary, /could not be recorded/);
    assert.doesNotMatch(summary, /fix from task #\d+ is in/);
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("a rebuild under a stored moved car never starts more cars than the runs allowed: the moved car takes one of them", async () => {
  const dbs: Db[] = [];
  try {
    const t = await triageWorld(dbs, "k", { moved: false, runs: 2, waiting: Array.from({ length: 30 }, (_, i) => i + 4) });
    await moveUp(t.w, t.red);
    const train = await loadTrain(t.db, REPO);
    assert.ok(train.cars.filter((c) => c.prAt !== null).length <= 2, "no more CI runs than the runs allowed");
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("an ejection, and a rebuild under a stored moved car, run their cars on the integration PRs already open: no PR is opened or closed while PRs wait to fill them", async () => {
  const db = await migrated();
  try {
    loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
    const [red, a, b] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipR", below: null, root: "main1", members: [member(1), member(2), member(8)], state: "open" },
      { repo: REPO, base: "tipR", tip: "tipA", below: null, root: "main1", members: [member(3)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(4)], state: "open" },
    ], AT, "test");
    // GitHub's integration PRs, by branch: a start adopts the open PR of its branch, else opens the next number.
    const open = new Map<string, number>();
    let next = 100;
    for (const c of [red!, a!, b!]) {
      open.set(c.branch, ++next);
      await updateCars(db, REPO, [{ id: c.id, at: AT, set: { pr: { number: next, url: `https://example.test/pr/${next}` }, fork: `org/${REPO}`, prAt: AT } }]);
    }
    const first = new Set(open.values());
    const opened: number[] = [];
    const closed: number[] = [];
    const w = worldOf(db, [1, 2, 3, 4, 5, 6, 7, 8].map(waiting));
    w.ctx.ci = {
      ...w.ctx.ci,
      start: async (car: Car) => {
        let pr = open.get(car.branch);
        if (pr === undefined) { pr = ++next; open.set(car.branch, pr); opened.push(pr); }
        return { ok: true, pr: { number: pr, url: `https://example.test/pr/${pr}` }, fork: `org/${REPO}`, at: LATER };
      },
      close: async (car: Car) => { if (car.pr && open.get(car.branch) === car.pr.number) { open.delete(car.branch); closed.push(car.pr.number); } },
    } as CarCi;
    const inUse = async (): Promise<number[]> => (await loadTrain(db, REPO)).cars.map((c) => c.pr?.number ?? -1);

    // #2 is ejected from the red car: it and the cars above are rebuilt, each on a PR that is open.
    const facts = noFacts({ culprits: [{ number: 2, head: "head2", car: red!.id, source: "trace", reason: "the panic at src/a.rs:3 is in its commit" }] });
    await applyVerdict(w.ctx, await loadTrain(db, REPO), red!, failed(), facts, decideFailure(red!, failed(), facts, PARAMS), { start: startInto(w), rebuild: REBUILD });
    const ejected = await inUse();
    assert.equal(ejected.length, first.size, "a car for each open PR");
    assert.ok(ejected.every((n) => first.has(n)), "the cars run on the PRs already open, the red car's included");
    assert.deepEqual(ejected, [...ejected].sort((x, y) => x - y), "the oldest open PR is the bottom car's");

    // The bottom car's PRs go on top of the others, as a stored moved car's do in a rebuild under it: the train keeps the same PRs.
    const bottom = (await loadTrain(db, REPO)).cars[0]!;
    await moveUp(w, bottom);
    assert.ok((await loadTrain(db, REPO)).cars.at(-1)?.moved);
    const moved = await inUse();
    assert.equal(moved.length, first.size);
    assert.ok(moved.every((n) => first.has(n)), "the moved car and the cars under it run on the PRs already open");
    assert.deepEqual(moved, [...moved].sort((x, y) => x - y), "the oldest open PR is still the bottom car's");
    assert.deepEqual(opened, [], "no integration PR was opened");
    assert.deepEqual(closed, [], "no integration PR was closed while PRs waited");
  } finally {
    await db.close();
  }
});

/**
 * GitHub's integration PRs for `w`, by branch: a start adopts the open PR of its car's branch, else opens the next number; a close
 * closes it. `give` records a car's PR as open on its branch.
 */
function githubPrs(w: World, db: Db) {
  const open = new Map<string, number>();
  let next = 100;
  const opened: number[] = [];
  const closed: number[] = [];
  w.ctx.ci = {
    ...w.ctx.ci,
    start: async (car: Car) => {
      let pr = open.get(car.branch);
      if (pr === undefined) { pr = ++next; open.set(car.branch, pr); opened.push(pr); }
      return { ok: true, pr: { number: pr, url: `https://example.test/pr/${pr}` }, fork: `org/${REPO}`, at: LATER };
    },
    close: async (car: Car) => { if (car.pr && open.get(car.branch) === car.pr.number) { open.delete(car.branch); closed.push(car.pr.number); } },
  } as CarCi;
  const give = async (c: Car): Promise<number> => {
    open.set(c.branch, ++next);
    await updateCars(db, REPO, [{ id: c.id, at: AT, set: { pr: { number: next, url: `https://example.test/pr/${next}` }, fork: `org/${REPO}`, prAt: AT } }]);
    return next;
  };
  return { open, opened, closed, give };
}

test("a split, a rebuild under a moved car waiting for its triage, and an outside push that empties a car open no PR while open ones are left, and close none", async () => {
  const dbs: Db[] = [];
  try {
    // A split of a red car with cars above: the parts and the cars above run on the open PRs, and only one car more than those opens one.
    {
      const db = await migrated();
      dbs.push(db);
      const [red, a, b] = await openBurst(db, [
        { repo: REPO, base: "main1", tip: "tipR", below: null, root: "main1", members: [member(1), member(2), member(3), member(4)], state: "open" },
        { repo: REPO, base: "tipR", tip: "tipA", below: null, root: "main1", members: [member(5)], state: "open" },
        { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(6)], state: "open" },
      ], AT, "test");
      const w = worldOf(db, [1, 2, 3, 4, 5, 6].map(waiting));
      const gh = githubPrs(w, db);
      const first = [await gh.give(red!), await gh.give(a!), await gh.give(b!)];
      const verdict = { kind: "split" as const, parts: splitParts(red!.members, 2) };
      const before = await loadTrain(db, REPO);
      await applyVerdict(w.ctx, before, before.cars[0]!, failed(), noFacts(), verdict, { start: startLayers, rebuild: REBUILD });
      const train = await loadTrain(db, REPO);
      assert.deepEqual(train.cars.map((c) => c.pr?.number), [...first, ...gh.opened], "the cars run on the open PRs, the oldest at the bottom");
      assert.deepEqual([gh.opened.length, gh.closed], [1, []], "one PR opened, none closed");
      assert.deepEqual(prSlots(await loadEndedCarPrs(db, REPO), [], train.cars), []);
    }
    // A rebuild below a moved car that waits for its triage, not started yet: the PR it took is known from the car it took it from.
    {
      const db = await migrated();
      dbs.push(db);
      const [red] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipR", below: null, root: "main1", members: [member(1), member(2)], state: "open" }], AT, "redburst");
      const w = worldOf(db, [waiting(1), waiting(3)]);
      const gh = githubPrs(w, db);
      const [below] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipP", below: null, root: "main1", members: [member(3)], state: "open" }], AT, "below");
      const first = [await gh.give(red!), await gh.give(below!)].sort((x, y) => x - y);
      await updateCars(db, REPO, [{ id: red!.id, at: AT, set: { state: "superseded" } }]);
      const task = await insertTask(db, { item: { repo: REPO, number: 2 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: red!.id, tip: "tipR", base: "tipR~before", prs: [1, 2] } }, requestedBy: null, headAtStart: "head2" }, AT);
      await openBurst(db, [{ repo: REPO, base: "tipP", tip: "tipM", below: null, root: "main1", members: [member(1), member(2)], state: "checking", moved: true, parentId: red!.id, fixAt: AT, fixTask: task.id, branch: red!.branch }], AT, "moved");
      await rebuildUnder(w.ctx, await loadTrain(db, REPO), 0, "main1", { text: "#3 left", cause: "left" }, { ...REBUILD, drop: new Set([3]) });
      const train = await loadTrain(db, REPO);
      const moved = train.cars.at(-1)!;
      assert.ok(moved.moved && moved.pr === null, "the moved car was rebuilt and still waits for its triage");
      assert.equal(moved.branch, red!.branch, "it keeps the oldest PR, the one it took from the red car, though its row has no PR yet");
      assert.deepEqual((prSlots(await loadEndedCarPrs(db, REPO), [], train.cars)).map((x) => x.pr), [first[1]], "the emptied car's PR is spare");
      assert.deepEqual([gh.opened, gh.closed], [[], []], "no PR opened or closed");
    }
    // An outside push whose rebuild leaves a car with none of its PRs: its PR is spare, not closed, while PR 4 waits for a car.
    {
      const db = await migrated();
      dbs.push(db);
      const cars = await openBurst(db, [1, 2, 3].map((n, i) => ({ repo: REPO, base: i ? `tip${n - 1}` : "main1", tip: `tip${n}`, below: null, root: "main1", members: [member(n)], state: "open" as const })), AT, "test");
      const w = worldOf(db, [waiting(1), waiting(3), waiting(4)]);
      const gh = githubPrs(w, db);
      const first: number[] = [];
      for (const c of cars) first.push(await gh.give(c));
      await rebuildFrom(w.ctx, await loadTrain(db, REPO), 0, "main2", { text: "the default branch moved", cause: "outside" }, REBUILD);
      const train = await loadTrain(db, REPO);
      assert.deepEqual(train.cars.map((c) => c.pr?.number), first.slice(0, 2), "the rebuilt cars run on the two oldest PRs");
      assert.deepEqual((prSlots(await loadEndedCarPrs(db, REPO), [], train.cars)).map((x) => x.pr), [first[2]], "the emptied car's PR is spare for PR 4's car");
      assert.deepEqual([gh.opened, gh.closed], [[], []], "no PR opened or closed");
    }
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("a spare PR closed since its car ended is not handed out: the next car takes the open spare, even when it is newer", async () => {
  const db = await migrated();
  try {
    const ended = await openBurst(db, [1, 2].map((n) => ({ repo: REPO, base: "main1", tip: `tip${n}`, below: null, root: "main1", members: [member(n)], state: "open" as const })), AT, "old");
    const w = worldOf(db, [waiting(3)]);
    const gh = githubPrs(w, db);
    const [older, newer] = [await gh.give(ended[0]!), await gh.give(ended[1]!)];
    await updateCars(db, REPO, ended.map((c) => ({ id: c.id, at: AT, set: { state: "superseded" as const } })));
    // A person closed the older one; the sweep's live read records it.
    gh.open.delete(ended[0]!.branch);
    await retireCarPrs(db, REPO, [older]);
    const news = [{ repo: REPO, base: "main1", tip: "tip3", below: null, root: "main1", members: [member(3)], state: "checking" as const, branch: undefined as string | undefined }];
    reusePrs(prSlots(await loadEndedCarPrs(db, REPO), [], []), news);
    const [car] = await openBurst(db, news, LATER, "next");
    const r = await w.ctx.ci.start(car!);
    assert.ok(r.ok && r.pr.number === newer, "the car runs on the open spare");
    assert.deepEqual(gh.opened, [], "no PR is opened");
  } finally {
    await db.close();
  }
});
