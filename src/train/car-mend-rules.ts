// When the merge of an entry in a red car is repaired (car-mend.ts): a sure verdict blames a small error, one that a few lines fix, on that
// entry alone. Pure. With `watch` the repair is only stored: no rule reads it, so every decision, build, rider and comment stays as without it.
import { foundFor, isCarCheck, nameOf } from "./car-check-rules.ts";
import { readIsComing, readMayStillCome } from "./car-read-verdicts.ts";
import type { Car, Entry, Job, Snapshot, Verdict } from "./types.ts";
import { ask, CONFIDENT, isLive, jobKey, type View } from "./view.ts";

/** How long a repair may take from when it is asked. A job without a result then ends as refused, and no other is asked for the entry. */
export const MEND_MS = 30 * 60_000;
/** Why a repair that took too long is none. */
export const NO_REPAIR_IN_TIME = "no repair in time";
/** Why an entry that went out of the train before its session began gets no repair. */
export const LEFT_TRAIN = "the pull request left the train and is fixed on its own";

/** An entry is repaired once, whatever failed: its key is the entry's alone. */
export const mendKey = (entry: number): string => jobKey({ kind: "car mend", input: { entry } });

/** The file an error of a failed build names (logs.ts buildErrors: `path: message`). Null: it names none. */
export const fileOf = (error: string): string | null => {
  const path = /^(\S+?): /.exec(error)?.[1];
  return path && /[./]/.test(path) && !path.startsWith("error") ? path : null;
};

/**
 * Whether the failure is small: a compile error, a lint (the limits of clippy on a function's size or complexity among them) or a format
 * error, each in a file it names. A failing test is not: what a test should expect is a decision about the pull request. Nor is a failed
 * setup, a log that names no error, or an error that names no file.
 */
export function isSmall(s: Pick<Snapshot, "jobs" | "tips">, { sha, signature }: Pick<Verdict, "sha" | "signature">): boolean {
  if (isCarCheck(signature)) {
    const named = signature.split("\n").slice(1), found = foundFor(s.jobs, sha, signature), shown = new Set(found.map(nameOf));
    return named.length > 0 && named.every((one) => shown.has(one)) && found.every(({ step, file }) => step !== "tests" && file !== null);
  }
  const [check, ...errors] = signature.split("\n");
  if (!errors.length || errors.some((error) => error.startsWith("(") || fileOf(error) === null)) return false;
  const tip = s.tips.find((one) => one.sha === sha), checks = tip?.checks.is === "known" ? tip.checks.value : [];
  // The failure of the check that shows these errors: a build that stopped at them, not tests that failed.
  return checks.some(({ name, attempts }) => name === check && attempts.some(({ failure }) =>
    failure?.is === "known" && failure.value.stage === "build" && errors.every((error) => failure.value.tests.includes(error))));
}

/** The car with this tip, and the commit its line stands on. */
function carOf(s: Pick<Snapshot, "cars">, sha: string): { car: Car; on: string; members: Set<number> } | null {
  const car = s.cars.find(({ kind, tip }) => kind === "train" && tip.sha === sha);
  if (!car) return null;
  const members = new Set<number>();
  let bottom = car;
  for (let at: Car | undefined = car; at; at = s.cars.find(({ id }) => id === at?.parent)) { bottom = at; at.members.forEach((id) => members.add(id)); }
  return { car, on: bottom.on, members };
}

/**
 * The entry a verdict that decides for the repo blames alone for a small failure, the moment it is said: the rules of decide.ts named()
 * apart from whether the failure still stands, so that the repair begins while the rest of the car's CI runs. A verdict of the check of the
 * build pods decides only where that check is on, and one of the single checks of a car whose read may still come does not decide yet. An
 * entry that is out, or goes out in this step, gets none: the CI fix of its PR pushes a new commit, and a repair of the old one is of no use.
 */
export function mendable(v: View, verdict: Verdict): Entry | null {
  if (verdict.cause !== "entry" || verdict.confidence < CONFIDENT || verdict.entries.length !== 1) return null;
  const entry = v.s.entries.find(({ id }) => id === verdict.entries[0]);
  if (!isLive(entry) || v.leaving.has(entry.id) || entry.admittedAt >= verdict.at) return null;
  if (isCarCheck(verdict.signature) ? v.s.train.carCheck !== "on" : readIsComing(v.s, verdict.sha, v.now)) return null;
  const placed = v.line.find(({ car }) => car.tip.sha === verdict.sha);
  if (placed && !isCarCheck(verdict.signature) && readMayStillCome(v, placed)) return null;
  return isSmall(v.s, verdict) ? entry : null;
}

/** Once for each entry, as soon as such a verdict is there and its car still runs. After every rule, so that none of them sees it and it sees who goes out. */
export function askCarMends(v: View): void {
  if (!v.s.train.carMend) return;
  for (const verdict of v.s.verdicts) {
    const entry = mendable(v, verdict), found = entry ? carOf(v.s, verdict.sha) : null;
    if (!entry || !found?.members.has(entry.id)) continue;
    const input = { entry: entry.id, tip: verdict.sha, on: found.on, signature: verdict.signature, reason: verdict.reason, verdictAt: verdict.at };
    const job: Job = { key: mendKey(entry.id), requestedAt: v.now, kind: "car mend", input, result: null };
    ask(v, job, `a sure verdict blames a small error of ${verdict.sha.slice(0, 7)} on #${entry.pr} alone`);
  }
}
