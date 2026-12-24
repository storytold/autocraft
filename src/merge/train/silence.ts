// Workflow runs GitHub never created for a car: they are asked for again where the car is, so it keeps its commit and its place, and the
// other cars go on. GitHub's silence says nothing about the car's code, so it is never a failure.
import { saveTrainMarks } from "../../data/merge/index.ts";
import { JobEndedError } from "../../runner/job-scope.ts";
import type { Car, PassCtx, Train } from "./types.ts";

/**
 * Closes and reopens the PR of car `car`, which is due for it (ci.ts silentCar), and notes the time. `false` when GitHub refuses to reopen
 * that PR: only a new one gets the car its CI, which a rebuild opens. With no answer the next pass asks again.
 */
export async function askForRuns(ctx: PassCtx, train: Train, car: Car): Promise<boolean> {
  const asked = ctx.marks?.asked ?? {};
  const times = (asked[car.id]?.times ?? 0) + 1;
  let r: "asked" | "again" | "refused";
  try {
    r = ctx.ci.askRuns ? await ctx.ci.askRuns(car, times) : "refused";
  } catch (e) {
    if (e instanceof JobEndedError) throw e;
    ctx.log(`  ${car.branch}: its CI could not be asked for again: ${String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 160)}`);
    r = "again";
  }
  if (r === "asked" && ctx.marks) {
    const live = new Set(train.cars.map((c) => String(c.id)));
    ctx.marks.asked = { ...Object.fromEntries(Object.entries(asked).filter(([id]) => live.has(id))), [car.id]: { times, at: ctx.now.toISOString() } };
    await saveTrainMarks(ctx.db, ctx.repo, ctx.marks, ctx.now.toISOString());
  }
  return r !== "refused";
}
