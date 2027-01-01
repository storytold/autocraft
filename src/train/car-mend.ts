// The repair of an entry's merge in a red car (TaskTrigger.carMend): a conflict that git did not see. The train finds the entry's merge commit
// in the car, the commit below it, the errors and what the verdict said, and asks the item core for one session (MergeEvent `needs-car-mend`),
// which a conflict task runs with the limits of car-mend-limits.ts, the gate and the resolution review. What it came to is stored as the job's
// result: the repaired merge commit, or why there is none. With `watch` nothing reads it. Nothing is pushed to the PR's branch.
import { loadItems, refKey } from "../data/mirror/index.ts";
import { tasksOfAll } from "../data/task/index.ts";
import { entriesOut } from "../data/train/index.ts";
import type { ItemEvent } from "../item/contract.ts";
import { emitTogether } from "../item/events.ts";
import type { Task } from "../task/contract.ts";
import type { Reach } from "./ask.ts";
import { foundFor, inShort, isCarCheck } from "./car-check-rules.ts";
import { mendCheck } from "./car-mend-limits.ts";
import { fileOf, LEFT_TRAIN, MEND_MS, NO_REPAIR_IN_TIME } from "./car-mend-rules.ts";
import { mergesOf } from "./chain.ts";
import { failuresIn } from "./checks.ts";
import { known, refused, unknown } from "./git.ts";
import type { Rows } from "./io.ts";
import { failedLog, type Done } from "./judge.ts";
import type { Answer, CarMend, Entry, Job } from "./types.ts";

type Of = Extract<Job, { kind: "car mend" }>;
/** What the session is given: the car's tip, its commit below the entry's merge, that merge, the errors, the failed log, the verdict's reason and the files it may change. */
export type MendAsk = { tip: string; base: string; merged: string; errors: string[]; log: string; diagnosis: string; files: string[] };

/** How often the sessions that a repo's repairs wait for are looked at: they take minutes. */
const ROUND_MS = 60_000;
/** While no session of a repair has begun, the core is asked again so often: an ask it could not take then, as beside another task, is lost. */
const ASK_EVERY_MS = 5 * 60_000;
const LOG_CHARS = 6000, DIAGNOSIS_CHARS = 2000, WHY_CHARS = 1000;
const short = (sha: string) => sha.slice(0, 12);
const pause = (ms: number) => new Promise<void>((next) => setTimeout(next, ms));
const cut = (text: string, most: number) => (text.length > most ? `${text.slice(0, most)}…` : text);

const stored = (key: string, result: CarMend): Done => known([{ is: "job", key, result }]);

/** The session of this repair: the conflict task whose trigger has the job's key. */
export const mendTasks = (tasks: readonly Task[], key: string): Task[] => tasks.filter((task) => task.kind === "conflict" && task.trigger.carMend?.key === key);

const sessionsOf = async (reach: Reach, repo: string, pr: number, key: string): Promise<Task[]> => mendTasks((await tasksOfAll(reach.db, [{ repo, number: pr }])).get(`${repo}#${pr}`) ?? [], key);

/** The errors as the signature names them, the files they name, and the failed log they come from. */
async function errorsOf(reach: Reach, rows: Rows, { tip, signature }: Of["input"]): Promise<Answer<{ errors: string[]; named: string[]; log: string }>> {
  const errors = failuresIn(signature).map((one) => one.slice(one.indexOf("\n") + 1));
  if (isCarCheck(signature)) {
    const found = foundFor(rows.jobs, tip, signature);
    if (!found.length) return refused(`the check of ${short(tip)} in the build pods is not stored any more`);
    return known({ errors, named: found.flatMap(({ file }) => file ?? []), log: cut(found.map((one) => `${inShort(one)}\n${one.text}`).join("\n\n"), LOG_CHARS) });
  }
  const steps = await failedLog(reach, { sha: tip, signature, check: signature.split("\n")[0] ?? "" });
  if (steps.is !== "known") return steps;
  // A log ends with what failed.
  const log = steps.value.map(({ job, step, tail }) => `${job} / ${step}:\n${tail.slice(-LOG_CHARS)}`).join("\n\n");
  return known({ errors, named: errors.flatMap((error) => fileOf(error) ?? []), log: log.slice(-LOG_CHARS) });
}

/** The entry's merge in the car and what the session is given. Refused: there is nothing to repair, and the job ends with the reason. */
async function askOf(reach: Reach, rows: Rows, { input }: Of, entry: Entry): Promise<Answer<MendAsk>> {
  for (const [sha, answer] of await reach.git.have([input.tip, input.on, entry.sha])) if (answer.is !== "known") return answer.is === "refused" ? refused(`the commit ${short(sha)} is gone`) : answer;
  const merge = (await mergesOf(reach, input.on, input.tip)).find(({ merged }) => merged === entry.sha);
  if (!merge) return refused(`the car ${short(input.tip)} has no merge of ${short(entry.sha)}`);
  const base = (await reach.git.git.must(["rev-parse", `${merge.commit}^1`])).trim();
  const said = await errorsOf(reach, rows, input);
  if (said.is !== "known") return said;
  if (!said.value.named.length) return refused("its errors name no file");
  const files = [...new Set([...said.value.named, ...merge.files])].toSorted();
  return known({ tip: input.tip, base, merged: merge.commit, errors: said.value.errors, log: said.value.log, diagnosis: cut(input.reason, DIAGNOSIS_CHARS), files });
}

/**
 * Runs the repair of one entry's merge: asks the item core for its session and waits for that to end, at most MEND_MS from when the job was
 * asked. Then it ends as refused (NO_REPAIR_IN_TIME), a session still under way is stopped, and no other is asked for the entry. An entry
 * that went out before its session began (LEFT_TRAIN), one that landed, and a PR with a newer commit get none. A session that runs when its
 * entry goes out is waited for; the item core stops it when it holds back the CI fix of the PR (src/item/reduce.ts mendGivesWay).
 */
export async function mendJob(reach: Reach, rows: Rows, job: Of, every = ROUND_MS): Promise<Done> {
  const none = (why: string, more: Partial<CarMend> = {}): Done => stored(job.key, { at: Date.now(), errors: [], task: null, ...more, mended: false, why: cut(why, WHY_CHARS) } as CarMend);
  const entry = [...rows.entries, ...rows.culprits].find(({ id }) => id === job.input.entry);
  if (!entry) return none("the entry is not in the train any more");
  if (entry.state === "landed") return none("the entry landed");
  // Another process may have begun its session before it went out. One that only waits to begin is ended by the first round.
  if (entry.state === "out" && !(await sessionsOf(reach, rows.repo, entry.pr, job.key)).some(({ state }) => state !== "cancelled")) return none(LEFT_TRAIN);
  const asked = await askOf(reach, rows, job, entry).catch(unknown);
  if (asked.is === "refused") return none(asked.reason);
  // Past its time a job that cannot even be looked at again ends: nobody waits for it any more.
  if (asked.is === "unknown") return Date.now() < job.requestedAt + MEND_MS ? asked : none(NO_REPAIR_IN_TIME);
  const repos = waiting.get(reach.db) ?? waiting.set(reach.db, new Map()).get(reach.db)!;
  const here = repos.get(rows.repo) ?? repos.set(rows.repo, { all: new Set(), running: false, hurry: () => {} }).get(rows.repo)!;
  return new Promise((end) => {
    here.all.add({ job, entry, ask: asked.value, end });
    here.hurry();
    if (!here.running) void rounds(reach, here, every);
  });
}

type Mend = { job: Of; entry: Entry; ask: MendAsk; end: (done: Done) => void };
/** The repairs of a repo that this process waits for. One loop looks at all of them, so that what it reads does not grow with them. */
type Waiting = { all: Set<Mend>; running: boolean; hurry: () => void };
const waiting = new WeakMap<Reach["db"], Map<string, Waiting>>();

async function rounds(reach: Reach, here: Waiting, every: number): Promise<void> {
  here.running = true;
  const end = (one: Mend, done: Done) => { if (here.all.delete(one)) one.end(done); };
  // The jobs of one step are all here before the first round.
  await pause(0);
  while (here.all.size) {
    const seen = [...here.all];
    await round(reach, seen, end).catch((error: unknown) => { for (const one of seen) end(one, unknown(error)); });
    if (!here.all.size || [...here.all].some((one) => !seen.includes(one))) continue;
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((next) => { here.hurry = next; timer = setTimeout(next, every); });
    clearTimeout(timer);
  }
  here.running = false;
}

/** One look at all of them: 1 round trip, and 1 more for the asks and ends it tells the core. */
async function round(reach: Reach, all: readonly Mend[], end: (one: Mend, done: Done) => void): Promise<void> {
  const { db } = reach, { repo } = reach.git;
  const item = (one: Mend) => ({ repo, number: one.entry.pr });
  const prs = [...new Map(all.map((one) => [one.entry.pr, item(one)])).values()];
  const [tasks, mirrored, left] = await db.together(() => Promise.all([tasksOfAll(db, prs), loadItems(db, prs, "pr"), entriesOut(db, repo, all.map((one) => one.entry.id))]));
  const events: ItemEvent[] = [];
  const at = new Date().toISOString();
  for (const one of all) {
    const { job, entry } = one;
    const none = (why: string, task: number | null = null) => stored(job.key, { at: Date.now(), errors: one.ask.errors, task, mended: false, why: cut(why, WHY_CHARS) });
    const mine = mendTasks(tasks.get(`${repo}#${entry.pr}`) ?? [], job.key);
    const live = mine.find((task) => task.state === "queued" || task.state === "running");
    const done = mine.findLast((task) => task.state === "done");
    const late = Date.now() >= job.requestedAt + MEND_MS;
    if (done && !live) {
      // A repair that cannot be fetched or checked now is tried again, but not past its time.
      const said = await endOf(reach, one, done).catch(unknown);
      end(one, said.is !== "known" && late ? none(NO_REPAIR_IN_TIME, done.id) : said);
      continue;
    }
    const cancelled = mine.findLast((task) => task.state === "cancelled");
    const stop = (reason: string) => events.push({ item: item(one), at, key: `train-mend-ended:${job.key}`, kind: "merge-event", event: { kind: "car-mend-ended", item: item(one), head: entry.sha, key: job.key, reason } });
    // Its entry went out. A session that runs may finish; one that has not begun, or that the core stopped for the CI fix, makes no repair.
    if (left.has(entry.id) && live?.state !== "running") {
      if (live) stop(LEFT_TRAIN);
      end(one, none(LEFT_TRAIN, live?.id ?? cancelled?.id ?? null));
      continue;
    }
    if (late) {
      // The session that is still under way stops: nobody waits for what it makes.
      if (live) stop(NO_REPAIR_IN_TIME);
      end(one, none(NO_REPAIR_IN_TIME, live?.id ?? null));
      continue;
    }
    if (live) continue;
    if (cancelled) { end(one, none("its session was stopped", cancelled.id)); continue; }
    const head = mirrored.get(refKey(repo, entry.pr))?.head_oid;
    if (head && head !== entry.sha) { end(one, none("the pull request has a newer commit")); continue; }
    // The core takes an event once by its key: a new ask goes out only every ASK_EVERY_MS while no session has begun.
    const ask = one.ask, round = Math.floor((Date.now() - job.requestedAt) / ASK_EVERY_MS);
    events.push({ item: item(one), at, key: `train-mend:${job.key}:${round}`, kind: "merge-event", event: { kind: "needs-car-mend", item: item(one), head: entry.sha, key: job.key, ...ask } });
  }
  if (events.length) await emitTogether(db, events);
}

/** What the session came to. A repair is checked again here, in the train's clone, before it is stored. */
async function endOf(reach: Reach, { job, entry, ask }: Mend, task: Task): Promise<Done> {
  const { errors } = ask;
  const none = (why: string, lines?: number) => stored(job.key, { at: Date.now(), errors, task: task.id, mended: false, why: cut(why, WHY_CHARS), ...(lines === undefined ? {} : { lines }) });
  const made = task.result?.carMend;
  if (task.outcome !== "pushed" || !made) return none(task.result?.summary || task.result?.cannot?.detail || `its session ended ${task.outcome ?? "without an outcome"} with no repair`);
  // A session that ended after the time it had made no repair in time, whatever it made.
  if (task.endedAt && Date.parse(task.endedAt) > job.requestedAt + MEND_MS) return none(NO_REPAIR_IN_TIME);
  const kept = await reach.git.git.keptCommit(made.commit, made.remote, made.branch);
  if (kept === "unknown") return unknown(`the repair ${made.commit} could not be fetched`);
  if (kept === "gone") return none(`the repair ${short(made.commit)} is gone from ${made.remote ?? "AutoCraft's clone"}`);
  const parents = (await reach.git.git.must(["rev-list", "--parents", "-n", "1", made.commit])).trim().split(" ").slice(1);
  if (parents[0] !== entry.sha || parents[1] !== ask.base) return none(`the repair ${short(made.commit)} is no merge of ${short(entry.sha)} onto ${short(ask.base)}`);
  const check = await mendCheck(reach.git.git, ask.merged, made.commit, new Set(ask.files));
  if (check.problems.length) return none(`the repair breaks its limits: ${check.problems.join("; ")}`, check.lines);
  return stored(job.key, { at: Date.now(), errors, task: task.id, mended: true, base: ask.base, commit: made.commit, ...(made.remote ? { remote: made.remote } : {}), ...(made.branch ? { branch: made.branch } : {}), lines: check.lines, diff: check.diff });
}
