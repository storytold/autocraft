// The place of an approved version in the merge train. Once a PR is queued at the head it was approved at, that head keeps its place in
// the queue and in its car until it lands, whatever else happens on the PR: placeHolds has the complete list of what ends it. Tasks,
// reviews, findings and questions go on beside it. While the PR is at that head, its queue mark says so (ItemRow.mergeQueued). After a
// push the car keeps the approved version it was built with and tested (ItemRow.mergeRiding): it lands that one, and the PR stays open
// with the newer commits, which are reviewed at once and land through a car of their own.
import { settledFindings } from "../task/outside.ts";
import type { Task } from "../task/contract.ts";
import { AUTO_RULE, askedByPerson, sameApproval, type Facts, type ItemRow, type MergeLanded, type MergeRiding, type Next, type Part } from "./contract.ts";
import { newOwnFailure, resolutionHolds, sensitiveSays, stopParts, uncleanAtDefault } from "./next.ts";

type PrFacts = Extract<Facts, { kind: "pr" }>;

/** The newer heads a ride keeps. */
const NEWER_MAX = 50;

/**
 * Whether the approved version of the PR at `head` keeps its place in the merge train, whatever next() decides about the PR. What ends
 * it, completely:
 * - the PR is closed, a draft, or into another base branch;
 * - a person's hold, stop, park, release or close, or the approval withdrawn;
 * - its approver known to have no write access any more (a failed read says nothing);
 * - a writer's changes-requested review;
 * - an item a person said it waits for that has not merged;
 * - on the automatic rule's approval, content at that head, or a part a review found, that the rule leaves to a person: after a push,
 *   not a part found on the newer commits (Part.stopAt), but one found at a head that is not known;
 * - the train itself: it ejected that head, found that it does not merge, or a rule on GitHub that only a person can clear refused its
 *   landing.
 * A change of the PR a person asks for at that head ends it too, which the step that takes the command in knows (PersonAsk).
 * In no car yet, so does what would only fail the next car: a conflict with the default branch, and a new failure of the PR's own CI.
 */
export function placeHolds(f: PrFacts, head: string): boolean {
  const { row, github: gh, merge } = f;
  if (gh.state !== "open" || gh.draft || gh.base !== gh.defaultBranch) return false;
  if (row.parked || row.goal !== "merge" || !row.approved || !merge.approverCanWrite || merge.changesRequested) return false;
  if ((f.links?.waitsOn ?? []).some((l) => l.hold && l.state !== "merged")) return false;
  const rule = row.approved.login === AUTO_RULE;
  const newer = gh.head === head ? [] : [gh.head, ...row.mergeRiding?.newer ?? []];
  if (rule && (f.sensitiveBarred?.includes(head) || stopParts(row.parts).some((p) => !p.stopAt || !newer.includes(p.stopAt)))) return false;
  if (gh.head !== head) return true;
  const content = rule ? sensitiveSays(f, true) : null;
  if (Array.isArray(content) && content.length) return false;
  const { ejected, refused, unbuildable } = merge;
  if (ejected || (refused && (!refused.canClear || refused.repin))) return false;
  if (refused?.conflict && !resolutionHolds(f) && !(unbuildable?.asked && unbuildable.base === refused.conflict.main)) return false;
  if (merge.batch) return true;
  return !((merge.mergeable === "conflicting" || uncleanAtDefault(f)) && !resolutionHolds(f)) && !newOwnFailure(f);
}

/**
 * The version of the PR that rides in its car after this step's events, or null. `original`: the row before the step; `f`: the facts
 * next() reads, with the step's events in their row; `approved`: whether no event of the step withdrew the approval the row had; `said`:
 * what a person's message in the step asked for. Pure.
 *
 * It starts when the head moved, by anyone's push, from the head the PR was queued at (or was held at by a merge pause that still
 * holds; the landing's guard refuses the merge while it does; or that its car is landing), in a car that may keep it (MergeFacts.batch
 * `keeps`). A version of the automatic rule's whose content was never read starts none: nothing reads a head the PR has moved past. It ends once the car landed or ended, and with what ends the place of an approved version (placeHolds). An approval given
 * in the row's own place while it stands is the ride's too: a person takes over the automatic rule's, or one whose access cannot be read.
 */
export function ridingOf(original: ItemRow, f: Facts, approved: boolean, said: PersonAsk | null): MergeRiding | null {
  if (f.kind !== "pr") return null;
  const { row, github: gh, merge } = f;
  const car = merge.batch;
  if (!car?.keeps) return null;
  const rode = row.mergeRiding ?? rideStart(original, f);
  // An approval changed outside this step (a writer that does not know the mark) withdraws the one the version rides on.
  if (!rode || !approved || !row.approved || !sameApproval(rode.approved, original.approved)) return null;
  const ride = sameApproval(rode.approved, row.approved) ? rode : { ...rode, approved: row.approved };
  if (ride.car !== car.id || ride.head !== car.head || !placeHolds(f, ride.head)) return null;
  const newer = [gh.head, gh.checksHead, f.review.headLeft].filter((h): h is string => !!h && h !== ride.head && !ride.newer.includes(h));
  const asked = said?.parts.filter((n) => !ride.asked.includes(n)) ?? [];
  if (!newer.length && !asked.length && ride.fullReview === row.fullReview) return ride;
  return { ...ride, newer: [...ride.newer, ...newer].slice(-NEWER_MAX), asked: [...ride.asked, ...asked], fullReview: row.fullReview };
}

function rideStart(original: ItemRow, f: PrFacts): MergeRiding | null {
  // While its car lands, the merge call holds the queue mark (MergeStarted `stands`).
  const call = original.mergeStarted;
  const landing = call?.stands === original.version && call.call.by === "batch" && call.call.batch === f.merge.batch?.id ? { head: call.head, at: call.at } : null;
  const at = original.mergeQueued ?? (f.paused.merge && !original.mergePaused?.unread ? original.mergePaused : null) ?? landing;
  if (!at || !original.approved || !f.merge.batch) return null;
  // The push may show first in a newer read of the PR's checks or in a run's own read, before the mirror has the new head.
  if (at.head === f.github.head && f.github.checksHead === undefined && !f.review.headLeft) return null;
  const read = f.review.outsideReading;
  return {
    car: f.merge.batch.id, head: at.head, at: at.at, approved: original.approved, since: f.now,
    settled: settledFindings(original.parts), outside: read?.head === at.head ? { at: read.at, open: read.open } : null, newer: [], listed: listedIn(original.parts), asked: [], fullReview: f.row.fullReview,
  };
}

const listedIn = (parts: readonly Part[]): Part[] => parts.filter((p) => p.state === "listed");

/**
 * ItemRow.mergeLanded once car `car` landed the approved version `l`: by the ride in that car, the row's own or, when the row lost it
 * before it heard of the landing (closed meanwhile), the train's. With neither, the push came during the landing and nothing on the
 * row is of the newer commits yet.
 */
export function landedOf(row: ItemRow, car: number, l: { head: string; sha: string; base: string; ride?: MergeRiding }, at: string): MergeLanded {
  const ride = row.mergeRiding?.car === car && row.mergeRiding.head === l.head ? row.mergeRiding : l.ride;
  const { approved, since, newer, listed } = ride ?? { approved: row.approved, since: at, newer: [], listed: listedIn(row.parts) };
  return { head: l.head, sha: l.sha, base: l.base, at, approved, since, newer, listed };
}

/**
 * Whether task `t` read or made the landed version or one before it: it covers that head, or it was made before the newer commits and
 * covers none of them.
 */
export function ofLanded(l: MergeLanded, t: Pick<Task, "pushedHead" | "headAtStart" | "result" | "createdAt">): boolean {
  const covers = t.pushedHead ?? t.result?.steeredTo ?? t.headAtStart;
  return covers === l.head || (t.createdAt < l.since && !(covers && l.newer.includes(covers)));
}

/**
 * What a person's command or answer asked for: `head`, the head they were shown, null when their surface named none; `work`: a change
 * of the PR (a push, a fix of a part, an update, or something of the author), which a review, a question or a repeated merge is not;
 * `parts`: the parts it asked to fix.
 */
export type PersonAsk = { head: string | null; work: boolean; parts: number[] };

/** What the command or answer that made `row` of `before` asked for. Pure. */
export function askedOf(before: ItemRow, o: { row: ItemRow; said?: { asksChange?: boolean | undefined; fixes?: number[] | undefined } }, head: string | null): PersonAsk {
  const work = o.said?.asksChange === true;
  // Instructions handed over from the issue are planned as the person's parts with no command of their own.
  const had = new Set(before.parts.map((p) => p.n));
  const handed = o.row.parts.filter((p) => p.source === "person" && p.state === "planned" && !had.has(p.n)).map((p) => p.n);
  return { head, work: work || handed.length > 0, parts: [...(work ? o.said?.fixes ?? [] : []), ...handed] };
}

/**
 * Whether `ride` goes on once next() gave `n`: until the PR is queued at the riding head again, whose queue mark then takes over, or a
 * person asks for a change (`said`) of that version: at the head they were shown, else the PR's own. What they ask for on a newer head
 * the item knows is on the newer commits. With the PR's own head back at the riding one, a change they asked for that is still open ends
 * the ride too (openAsks).
 */
export function ridesOn(ride: MergeRiding, f: Facts, n: Next, said: PersonAsk | null): boolean {
  if (n.type === "merge" || f.kind !== "pr") return false;
  const at = said?.head ?? f.github.head;
  if (said?.work && (at === ride.head || !ride.newer.includes(at))) return false;
  return f.github.head !== ride.head || !openAsks(ride, f);
}

/** Whether a change of the PR a person asked for, at whatever head, is still open on the item. */
function openAsks(ride: MergeRiding, f: PrFacts): boolean {
  const { row, live } = f;
  return !!row.droppedWork?.length || !!row.updateFirst || !!row.authorAsk
    || row.requests.some((r) => r.pushes && askedByPerson(r)) || (!!live.pushing && askedByPerson(live.pushing.task))
    || row.parts.some((p) => p.state === "planned" && (p.source === "person" || ride.asked.includes(p.n)));
}
