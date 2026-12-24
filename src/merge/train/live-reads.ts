// What a landing reads of its members right before the push: each writer's review and other reviewers' findings, for all of them in a
// few queries (src/github/read-prs.ts). A read GitHub did not answer is no word against a PR. The readings a landing took and could not
// use, because another member's read failed, serve the next passes for LANDING_KEEP_MS (TrainMarks `read`), so those read only the
// rest. The tables hold what a kept reading said, with whatever the mirror took in since.
import { loadGates } from "../../data/mirror/index.ts";
import { loadOutsideReads } from "../../data/task/index.ts";
import { saveTrainMarks } from "../../data/merge/index.ts";
import type { LandMember } from "../../github/guard.ts";
import { readPrs, type PrsRead } from "../../github/read-prs.ts";
import { itemId } from "../../item/contract.ts";
import type { OutsideRef } from "../../task/contract.ts";
import { newerActivity } from "../../task/outside.ts";
import { OUTSIDE_FIELDS, type LivePr } from "../../task/review/discussion.ts";
import { FORMAL_REVIEWS, type FormalNode, type WriterReview } from "../writer-reviews.ts";
import type { PassCtx } from "./types.ts";

/** The selection of one member: its writers' reviews (changes-requested.ts) and the discussion outside findings come from. */
export const MEMBER_FIELDS = `number ${FORMAL_REVIEWS} ${OUTSIDE_FIELDS}`;
export type MemberPr = LivePr & { number: number; latestOpinionatedReviews?: { nodes?: FormalNode[] } | null };

/**
 * Members per query. GitHub gives up on a query after about 10 s and allows 500,000 nodes: a member with 100 threads and as many
 * reviews is about 700 of them, most members a few.
 */
const MEMBERS_PER_QUERY = 20;
/** How long a landing's reading of a member serves later passes. */
const LANDING_KEEP_MS = 5 * 60_000;

export const readMembers = (ctx: PassCtx, numbers: readonly number[]): Promise<PrsRead<MemberPr>> =>
  readPrs<MemberPr>(ctx.deps.querier, ctx.repo, numbers, MEMBER_FIELDS, MEMBERS_PER_QUERY, ctx.deps.now);

/** A member's writer reviews and open outside findings as the tables hold them. */
export type StoredReading = { reviews: WriterReview[]; open: OutsideRef[] };

/** The reviews a gate row holds (review_gates.reviews); null when it could not hold them whole, or has none. */
export const reviewsOf = (json: string | null | undefined): WriterReview[] | null => {
  try {
    const v = JSON.parse(json ?? "null") as unknown;
    return Array.isArray(v) ? (v as WriterReview[]) : null;
  } catch {
    return null;
  }
};

/**
 * The members a landing read at most LANDING_KEEP_MS ago at the heads they land at, as the tables hold them now. One with a review,
 * comment or reply since then is not among them: it is read again. A version that rides after a push is always read. The readings of an
 * earlier pass only complete a landing with a member still to read: when they are all it needs, it reads those members again.
 */
export async function keptReadings(ctx: PassCtx, members: readonly LandMember[], own: (login: string) => boolean): Promise<Map<number, StoredReading>> {
  const out = new Map<number, StoredReading>();
  const read = ctx.marks?.read ?? {};
  const kept = members.filter((m) => {
    const r = read[m.number];
    return r?.head === m.head && ctx.now.getTime() - Date.parse(r.at) <= LANDING_KEEP_MS && ctx.riding?.get(m.number)?.head !== m.head;
  });
  if (!kept.length) return out;
  const keys = kept.map((m) => ({ repo: ctx.repo, number: m.number }));
  const [gates, outside] = await ctx.db.together(() => Promise.all([loadGates(ctx.db, keys), loadOutsideReads(ctx.db, keys)]));
  for (const m of kept) {
    const o = outside.get(itemId({ repo: ctx.repo, number: m.number }));
    const reviews = reviewsOf(gates.get(`${ctx.repo}#${m.number}`)?.reviews);
    if (!reviews || !o?.open || !o.at || o.head !== m.head || Date.parse(o.at) < Date.parse(read[m.number]!.at)) continue;
    if (newerActivity(o, own, m.head, [], ctx.now.toISOString()) === undefined) out.set(m.number, { reviews, open: o.open });
  }
  if (out.size === members.length) for (const n of [...out.keys()]) if (Date.parse(read[n]!.at) < ctx.now.getTime()) out.delete(n);
  return out;
}

/** The failed reads of a member in a row, by landings, from which it is judged by the mirror's last reviews, and the least time from the first of them. */
const UNREAD_LANDINGS = 3;
const UNREAD_MIN_MS = 3 * 60_000;

/**
 * Keeps `readings` (by PR number, the head and time of each) for the next passes and counts the failed read of each of `unread`; with
 * null readings the landing had them all, and what was kept is forgotten. Returns those of `unread` whose reads failed long enough.
 */
export async function keepReadings(ctx: PassCtx, readings: ReadonlyMap<number, { head: string; at: string }> | null, unread: readonly LandMember[]): Promise<LandMember[]> {
  const marks = ctx.marks;
  if (!marks || (!readings && !marks.read && !marks.unreadMembers)) return [];
  const at = ctx.now.toISOString(), had = marks.unreadMembers ?? {};
  const counts = new Map(unread.map((m) => {
    const was = had[m.number];
    return [m.number, was?.head === m.head ? { ...was, times: was.times + 1 } : { head: m.head, times: 1, since: at }] as const;
  }));
  delete marks.read;
  delete marks.unreadMembers;
  if (readings) marks.read = Object.fromEntries(readings);
  if (counts.size) marks.unreadMembers = Object.fromEntries(counts);
  await saveTrainMarks(ctx.db, ctx.repo, marks, at);
  return unread.filter((m) => { const c = counts.get(m.number)!; return c.times >= UNREAD_LANDINGS && ctx.now.getTime() - Date.parse(c.since) >= UNREAD_MIN_MS; });
}

/**
 * The writers' reviews the mirror last held of `members`, whose live reads keep failing. A member is left out, so it stays unread, when
 * the mirror holds none it could read whole, or shows a review newer than them.
 */
export async function lastKnown(ctx: PassCtx, members: readonly LandMember[], own: (login: string) => boolean): Promise<Map<number, WriterReview[]>> {
  const out = new Map<number, WriterReview[]>();
  if (!members.length) return out;
  const keys = members.map((m) => ({ repo: ctx.repo, number: m.number }));
  const [gates, outside] = await ctx.db.together(() => Promise.all([loadGates(ctx.db, keys), loadOutsideReads(ctx.db, keys)]));
  for (const m of members) {
    const gate = gates.get(`${ctx.repo}#${m.number}`), o = outside.get(itemId({ repo: ctx.repo, number: m.number })) ?? null;
    const reviews = reviewsOf(gate?.reviews);
    const at = [gate?.read_at, o?.at].flatMap((x) => (x ? [x] : [])).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
    if (reviews && newerActivity(o && { ...o, at }, own, m.head, [], ctx.now.toISOString()) === undefined) out.set(m.number, reviews);
  }
  return out;
}
