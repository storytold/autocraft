// GitHub's answer to the merge train's read of its members right before a landing (src/merge/train/live-reads.ts readMembers).

/** The PRs a query asks for, each under its alias (src/github/read-prs.ts). */
export const askedPrs = (q: string): number[] => [...q.matchAll(/pr(\d+): pullRequest\(number: \d+\)/g)].map((m) => Number(m[1]));

/** The answer when `q` is that read, else null: no reviews and no findings, but for what `one` gives a PR. */
export function memberReads(q: string, one: (number: number) => object = () => ({})): { repository: Record<string, object> } | null {
  if (!q.includes("latestOpinionatedReviews") || !q.includes("reviewThreads")) return null;
  const none = { reviews: { nodes: [] }, reviewThreads: { nodes: [] }, latestOpinionatedReviews: { totalCount: 0, nodes: [] } };
  return { repository: Object.fromEntries(askedPrs(q).map((n) => [`pr${n}`, { number: n, ...none, ...one(n) }])) };
}
