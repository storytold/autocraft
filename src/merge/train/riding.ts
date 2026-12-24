// Members whose PR was pushed to while they are in a car (ItemRow.mergeRiding): the car keeps the approved version it was built with,
// tests it and lands exactly that one, and the PR stays open with its newer commits. A rebuild takes that version along like a queued
// PR (carries), with the work of AutoCraft's for its landing its car holds (Held: the resolution of its conflict, the car's CI fixes),
// and the ride moves to the rebuilt car in the write that ends the old one (replaceWithRides), so it is never in two cars. A version the
// rebuilt car cannot hold so (a new conflict to resolve, a CI fix made without it) leaves the train then.
import { replaceCars, type CarUpdate, type MainAccepted, type RideMove } from "../../data/merge/index.ts";
import type { LandMember } from "../../github/guard.ts";
import { automatic, itemId, mergeRowAt, type ItemRow } from "../../item/contract.ts";
import { fixesOf, REPIN_BELOW, type BuildPr, type LaterPr } from "./build.ts";
import type { BuiltCar, Car, CarFixLookup, CarMember, NewCar, PassCtx, ResolutionLookup } from "./types.ts";

/** Why a version that rode in a car leaves it when the car is rebuilt without it. */
export const PUSHED_SINCE = "its car is rebuilt, and commits were pushed to it since it joined: they are reviewed before its next car";

/** Why PR `number` leaves a rebuilt car: `why`, or for one of `rides`, whose approved version waits for no other car, what becomes of it. */
export const whyLeft = (rides: { has(number: number): boolean }, number: number, why: string): string =>
  (rides.has(number) ? `its approved version left the merge train (${why === REPIN_BELOW ? "a car below waits for its repin" : why}); the newer commits pushed since are reviewed before its next car` : why);

/** Whether car `car` holds the version of member `m` that rides there after a push to its PR (PassCtx.riding). */
export const ridesIn = (ctx: Pick<PassCtx, "riding">, car: Pick<Car, "id">, m: Pick<CarMember, "number" | "head">): boolean => {
  const r = ctx.riding?.get(m.number);
  return r?.car === car.id && r.head === m.head;
};

/**
 * Whether car `car` may hold member `m` at a version its PR was pushed past: its CI started, or it is still to start, apart from a car
 * of one, which lands the PR's own head. Its tip holds that version with the work of AutoCraft's for its landing, if any. The stored
 * membership's `keeps` says the same (src/data/merge/facts.ts).
 */
export const mayRide = (car: Pick<Car, "state" | "burstId" | "tip">, m: Pick<CarMember, "head">): boolean =>
  car.burstId !== null && (car.state === "open" || (car.state === "checking" && car.tip !== m.head));

/** The work of AutoCraft's a car holds with a version that rides there: whether it merged a resolution of its conflict, and the car's CI fixes (car_fixes ids). */
export type Held = { resolved: boolean; fixes: readonly number[] };
export const heldWith = (car: Pick<Car, "carFixes">, m: Pick<CarMember, "resolved">): Held => ({ resolved: m.resolved, fixes: car.carFixes });

/**
 * Whether member `m` stays in car `car` as it is, by a version that rides there. A car whose CI has not started keeps none whose PR is
 * queued at a newer head (a writer that does not know the ride leaves its mark).
 */
export const staysRiding = (ctx: Pick<PassCtx, "riding" | "queue">, car: Car, m: CarMember): boolean =>
  ridesIn(ctx, car, m) && (car.state === "open" || (mayRide(car, m) && !ctx.queue.some((w) => w.item.number === m.number)));

/** Whether car member `m` is held out of the queue only by a merge pause, at its car head (PassCtx.paused). */
export const pausedAt = (ctx: Pick<PassCtx, "paused">, m: Pick<CarMember, "number" | "head">): boolean => ctx.paused?.get(m.number) === m.head;

/** Whether only the unread content of its head holds car member `m` out of the queue, at its car head (PassCtx.unread). */
export const unreadAt = (ctx: Pick<PassCtx, "unread">, m: Pick<CarMember, "number" | "head">): boolean => ctx.unread?.get(m.number)?.head === m.head;

/** Whether a rebuild of car `car` takes member `m` along at the version that rides there. */
export const carries = (ctx: Pick<PassCtx, "riding" | "queue" | "gone">, car: Car, m: CarMember): boolean =>
  ridesIn(ctx, car, m) && mayRide(car, m) && !ctx.gone?.has(`${m.number}@${m.head}`) && !ctx.queue.some((w) => w.item.number === m.number);

/** Whether a rebuild of car `car` keeps member `m`: queued at its car head, held out of the queue there only by a merge pause (its car then starts once the pause lifts) or an unread content check, or riding there. */
export const staysOn = (ctx: Pick<PassCtx, "riding" | "queue" | "paused" | "unread" | "gone">, car: Car, m: CarMember): boolean =>
  ctx.queue.some((w) => w.item.number === m.number && w.head === m.head) || pausedAt(ctx, m) || unreadAt(ctx, m) || carries(ctx, car, m);

/** What a car build gives (build.ts buildCar). */
type Built = BuiltCar & { later: LaterPr[]; held?: string };

/** What a car build looks up of AutoCraft's work for a PR's landing. */
export type Lookups = { resolution: ResolutionLookup; fix: CarFixLookup };

/** `look.fix` for the fixes `ids` alone. */
const onlyFixes = (look: CarFixLookup, ids: ReadonlySet<number>): CarFixLookup => async (number, head, onto) => {
  const f = ids.size ? await look(number, head, onto) : null;
  return f && ids.has(f.id) ? f : null;
};

/** `look` for a car that holds the PRs of `rides` at versions that ride: they go in as they were approved, with the work of AutoCraft's their car holds and no other. */
export const lookupsBut = (rides: ReadonlyMap<number, Held>, look: Lookups): Lookups => ({
  resolution: async (number, head, onto) => (rides.get(number)?.resolved === false ? null : await look.resolution(number, head, onto)),
  fix: async (number, head, onto) => {
    const held = rides.get(number);
    return await (held ? onlyFixes(look.fix, new Set(held.fixes)) : look.fix)(number, head, onto);
  },
});

/** `look` for building a car again as it is, with those of `rides` at versions that ride: the CI fixes are the car's own. */
export const lookupsAgain = (rides: ReadonlyMap<number, Held>, car: Pick<Car, "carFixes">, look: Lookups): Lookups =>
  lookupsBut(rides, rides.size ? { ...look, fix: onlyFixes(look.fix, new Set(car.carFixes)) } : look);

/**
 * Builds a car of `prs` with `build`, those of `rides` at the versions that ride (lookupsBut). `left` has those that
 * conflict (no resolution is asked for a head the PR has moved past), and all of them when the car takes a CI fix of another PR that
 * their car did not hold and that it also takes without them. Such a fix made with their commits is left out instead, as nothing would
 * take it once they left.
 */
export async function buildCarrying(prs: readonly BuildPr[], rides: ReadonlyMap<number, Held>, look: Lookups, build: (prs: readonly BuildPr[], look: Lookups) => Promise<Built>): Promise<{ built: Built; left: LaterPr[] }> {
  const riding = prs.filter((p) => rides.has(p.number));
  if (!riding.length) return { built: await build(prs, look), left: [] };
  let built = await build(prs, lookupsBut(rides, look));
  const leaves = (ps: readonly BuildPr[], why: string): LaterPr[] => ps.map((p) => ({ number: p.number, head: p.head, why }));
  const held = new Set(riding.flatMap((p) => rides.get(p.number)!.fixes));
  const takesNew = (b: Built): boolean => fixesOf(b.merged).some((id) => !held.has(id));
  if (takesNew(built)) {
    const rest = await build(prs.filter((p) => !rides.has(p.number)), look);
    if (takesNew(rest)) return { built: rest, left: leaves(riding, "its rebuilt car takes a CI fix") };
    built = await build(prs, lookupsBut(rides, { ...look, fix: onlyFixes(look.fix, held) }));
  }
  return { built: { ...built, unresolved: built.unresolved.filter((u) => !rides.has(u.number)) }, left: leaves(riding.filter((p) => built.unresolved.some((u) => u.number === p.number)), "it conflicts where its rebuilt car merges it") };
}

/**
 * buildCarrying of one layer of a rebuild below the PRs `up` of the layers above. A layer held for its repin is the rebuild's last car,
 * since the repin replaces its tip: the versions of `up` that ride, which wait for no other car, go into it, unless one of its own PRs would
 * then stay out. `up`: the PRs above that are in no car then. With `dry`, `build` starts no repin.
 */
export async function buildOver(prs: readonly BuildPr[], up: readonly BuildPr[], rides: ReadonlyMap<number, Held>, look: Lookups, build: (prs: readonly BuildPr[], look: Lookups, dry?: boolean) => Promise<Built>): Promise<{ built: Built; left: LaterPr[]; up: BuildPr[] }> {
  const tried = (ps: readonly BuildPr[]) => buildCarrying(ps, rides, look, (p, l) => build(p, l, true));
  const riders = up.filter((p) => rides.has(p.number));
  if (riders.length && (await tried(prs)).built.held) {
    const all = await tried([...prs, ...riders]);
    const merged = new Set(all.built.merged.map((m) => m.number));
    if (all.built.held && prs.every((p) => merged.has(p.number))) return { ...await buildCarrying([...prs, ...riders], rides, look, build), up: up.filter((p) => !rides.has(p.number)) };
  }
  return { ...await buildCarrying(prs, rides, look, build), up: [...up] };
}

/**
 * replaceCars of the cars `old`, which `ended` ends, with the rides that go along: every version of a PR that rides in one of them, by
 * the items' rows as that write finds them, moves to the new car that holds it, also one whose push came during the pass. The pass's
 * rides (PassCtx.riding) are then those of the new cars: one that ended meanwhile is in none, so the car that holds it does not start.
 */
export async function replaceWithRides(ctx: PassCtx, old: readonly Car[], ended: readonly CarUpdate[], cars: readonly NewCar[], at: string, runId: string, accepted?: MainAccepted): Promise<Car[]> {
  const from = new Map(old.flatMap((c) => c.members.flatMap((m) => (mayRide(c, m) ? [[`${m.number}@${m.head}`, c.id] as const] : []))));
  const moves = cars.flatMap((c, to) => c.members.flatMap((m): RideMove[] => {
    const car = from.get(`${m.number}@${m.head}`);
    return car === undefined ? [] : [{ from: car, to, number: m.number, head: m.head }];
  }));
  let moved: ReadonlySet<number> = new Set();
  const opened = await replaceCars(ctx.db, ctx.repo, ended, cars, at, runId, accepted, { moves, moved: (numbers) => { moved = numbers; } });
  const gone = new Set(old.map((c) => c.id));
  for (const r of [...ctx.riding?.values() ?? []]) {
    if (!gone.has(r.car)) continue;
    const car = moved.has(r.item.number) ? opened.find((c) => c.members.some((m) => m.number === r.item.number && m.head === r.head)) : undefined;
    if (car) ctx.riding!.set(r.item.number, { ...r, car: car.id, ride: { ...r.ride, car: car.id } });
    else ctx.riding!.delete(r.item.number);
  }
  return opened;
}

/**
 * Whether a rebuild of the train starts a car: a PR is queued, or in a car with only its content unread, or an approved version no merge
 * pause holds rides in a car, which the rebuilt car takes along. While a merge pause holds every PR it starts none, and the cars' runs would end for nothing.
 */
export const rebuildServes = (ctx: Pick<PassCtx, "queue" | "riding" | "paused" | "unread">): boolean =>
  ctx.queue.length > 0 || !!ctx.unread?.size || [...(ctx.riding?.values() ?? [])].some((r) => ctx.paused?.get(r.item.number) !== r.head);

/**
 * The members of `car` as its landing and its CI writes are granted for them: `car` names the car on each member it may land although
 * newer commits were pushed: its CI started, and it holds no work of AutoCraft's for that PR's landing (mayRide).
 */
export const carMembers = (car: Car): (CarMember & LandMember)[] =>
  car.members.map((m) => (car.state === "open" && mayRide(car, m) ? { ...m, car: car.id } : m));

/**
 * The verdicts of `car`'s members for a CI write of the car (guardRepo `members`), from their item rows; null when one is neither in the
 * merge queue at its car head, or held out of it there by its unread content alone, which keeps only the landing back, nor rides there, or a car whose CI has not started holds one that is queued at a newer head
 * (staysRiding). A riding version the automatic merge rule approved is no person's work, so the write needs the switches.
 */
export function carVerdicts(rows: ReadonlyMap<string, ItemRow>, car: Car): { ok: boolean }[] | null {
  const out: { ok: boolean }[] = [];
  for (const m of car.members) {
    const row = rows.get(itemId({ repo: car.repo, number: m.number }));
    const at = row?.mergePaused?.unread === "alone" && row.mergePaused.head === m.head ? row : mergeRowAt(row, m.head, car.id);
    if (!at || (at !== row && car.state !== "open" && (!mayRide(car, m) || row?.mergeQueued))) return null;
    out.push({ ok: at === row || !automatic(at) });
  }
  return out;
}
