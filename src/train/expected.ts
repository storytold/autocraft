// The checks a car must pass: the operator's list, and always those GitHub's rules require. What the newest landed cars ran is only
// proposed to the operator: a list that changes by itself could lose a check.
import { MERGE_CHECK_NAME } from "../item/contract.ts";
import type { Tip, Train } from "./types.ts";

type Check = Train["expected"][number];
export type Expected = {
  /** The operator's list, in a snapshot with the required ones. */
  checks: Check[];
  /** The names GitHub's rules require; null before they were read: until then nothing lands. */
  required: string[] | null;
  /**
   * The workflow files that run each check, by its name, as its newest runs showed them. Kept, since a check that few cars run is on none
   * of the commits a step reads. Empty: looked for in the runs of older cars too, and not found.
   */
  workflows?: Record<string, string[]>;
};
/** A check of a landed car. `ran`: it came to success or failure; one that was skipped says nothing of what the next car must pass. */
export type Ran = { name: string; app: string; ran: boolean; ms: number | null };

const MIN_MS = 60_000;

/**
 * The checks that ran in the newest landed cars (newest first) without a gap: in each of the last two at least, so a check that only
 * some cars have is not waited for, and a new one counts from its second landing.
 */
export function learned(cars: readonly (readonly Ran[])[], optional: (name: string) => boolean): Check[] {
  if (cars.length < 2) return [];
  const [newest = []] = cars;
  return newest.filter((c) => c.ran && c.name !== MERGE_CHECK_NAME && !optional(c.name)).flatMap(({ name, app }) => {
    const seen = cars.map((car) => car.find((c) => c.name === name && c.app === app));
    const gap = seen.findIndex((c) => !c?.ran);
    if ((gap >= 0 && gap < 2) || (gap >= 0 && seen.slice(gap).some((c) => c?.ran))) return [];
    return [{ name, app, usualMs: Math.max(MIN_MS, ...seen.flatMap((c) => (c?.ms ? [c.ms] : []))) }];
  });
}

/** The workflow files that run the checks with these names, as these commits show them, else as they were known `before`. */
export function workflowsSeen(names: readonly string[], tips: readonly Pick<Tip, "checks">[], before: Record<string, string[]> = {}): Record<string, string[]> {
  const checks = tips.flatMap((tip) => (tip.checks.is === "known" ? tip.checks.value : []));
  return Object.fromEntries([...new Set(names)].flatMap((name) => {
    const files = new Set(checks.flatMap((check) => (check.name === name && check.workflow ? [check.workflow] : [])));
    const seen = files.size ? [...files].toSorted() : before[name];
    return seen ? [[name, seen]] : [];
  }));
}

/** The list with the required checks. The app of one that no landed car ran is the one that reports it now, else GitHub Actions. */
export function withRequired(checks: readonly Check[], required: readonly string[], tips: readonly Tip[]): Check[] {
  const usualMs = Math.max(30 * MIN_MS, ...checks.map((c) => c.usualMs));
  const more = required.filter((name) => name !== MERGE_CHECK_NAME && !checks.some((c) => c.name === name)).map((name) => {
    const apps = new Set(tips.flatMap((t) => (t.checks.is === "known" ? t.checks.value.filter((c) => c.name === name).map((c) => c.app) : [])));
    return { name, app: apps.size === 1 ? [...apps][0]! : "github-actions", usualMs };
  });
  return [...checks, ...more];
}
