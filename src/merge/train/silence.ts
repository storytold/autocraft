// Workflow runs GitHub never created for a car: they are asked for again where the car is, a few times, then once on a new PR, and then a
// person is asked (ci.ts silentCar). The car keeps its commit and its place, and the other cars go on. GitHub's silence says nothing about
// the car's code, so it is never a failure.
import { saveTrainMarks } from "../../data/merge/index.ts";
import { JobEndedError } from "../../runner/job-scope.ts";
import { CAR_RUNS_ASKS, silentCar, type SilentVerdict } from "./ci.ts";
import { rebuildUnder, stackOf, type RebuildOptions } from "./outside.ts";
import { rebuildServes } from "./riding.ts";
import type { Car, PassCtx, Train } from "./types.ts";

/** What car `car`, whose CI did not report, waits for or is due for. Asks are counted by its tip, which a rebuild on a new PR keeps. */
export const silenceOf = (ctx: PassCtx, car: Car, untested = false): SilentVerdict => silentCar(car, ctx.params.ciMs, ctx.now, untested, ctx.marks?.asked?.[car.tip]);

/** Notes that GitHub was asked `times` times for the CI of car `car`, and forgets the tips no car has. */
async function noteAsked(ctx: PassCtx, train: Train, car: Car, times: number, refused = false): Promise<void> {
  if (!ctx.marks) return;
  const live = new Set(train.cars.map((c) => c.tip));
  ctx.marks.asked = { ...Object.fromEntries(Object.entries(ctx.marks.asked ?? {}).filter(([tip]) => live.has(tip))), [car.tip]: { times, at: ctx.now.toISOString(), ...(refused ? { refused: true as const } : {}) } };
  await saveTrainMarks(ctx.db, ctx.repo, ctx.marks, ctx.now.toISOString());
}

/**
 * Carries out `v` for car `car`: closes and reopens its PR, or, after enough of that or when GitHub refuses it, rebuilds the car on a new
 * PR, once. With no answer the next pass asks again. Returns the train after a rebuild, or null when the cars are as they were.
 */
export async function askForRuns(ctx: PassCtx, train: Train, car: Car, v: SilentVerdict, rebuild: RebuildOptions): Promise<Train | null> {
  if (v.kind !== "ask" && v.kind !== "replace") return null;
  if (v.kind === "ask") {
    const times = (ctx.marks?.asked?.[car.tip]?.times ?? 0) + 1;
    let r: "asked" | "again" | "refused";
    try {
      r = ctx.ci.askRuns ? await ctx.ci.askRuns(car, times) : "refused";
    } catch (e) {
      if (e instanceof JobEndedError) throw e;
      ctx.log(`  ${car.branch}: its CI could not be asked for again: ${String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 160)}`);
      r = "again";
    }
    if (r === "again") return null;
    if (r === "asked") { await noteAsked(ctx, train, car, times); return null; }
  }
  // With every PR paused a rebuild would end the cars and start none: the reopening is not tried again, the next pass replaces the PR.
  if (!rebuildServes(ctx)) {
    if (v.kind === "ask") await noteAsked(ctx, train, car, CAR_RUNS_ASKS, true);
    return null;
  }
  const idx = stackOf(train).findIndex((c) => c.id === car.id);
  // A moved car above it that waits for its triage is rebuilt in its place with its triage kept (outside.ts rebuildUnder).
  const after = await rebuildUnder(ctx, train, idx, car.base, { text: `${v.note}${v.kind === "ask" ? ", which GitHub refuses; it gets a new PR" : ""}`, cause: "silent" }, { ...rebuild, newPr: new Set([...rebuild.newPr ?? [], car.id]) });
  if (!after.cars.some((c) => c.id === car.id)) await noteAsked(ctx, after, car, CAR_RUNS_ASKS + 1);
  return after;
}
