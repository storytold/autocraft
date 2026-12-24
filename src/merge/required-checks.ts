// The checks each repo's default branch requires (its rules and branch protection), and whether they must have run on a branch that
// is up to date with it, as the merge train last read them from GitHub (src/merge/train/ci.ts rulesOf). Process memory: a merge pass gives
// it what the repo's train marks kept of an earlier process (pass.ts), and any other process that has not read them has none.

/** How long a reading serves the train before it reads the rules again: rules change rarely. */
export const REQUIRED_KEEP_MS = 10 * 60_000;

/**
 * `names`: the required checks, null while they were never read. `strict`: the rules require branches to be up to date
 * before merging (a ruleset's strict required-checks policy, classic protection's `strict`, or classic required checks whose
 * `strict` cannot be read), or allow no merge commits; null while it was never read in full. `workflows`: a ruleset requires a workflow of another repo, so GitHub runs it on every PR; null while it was never read.
 */
export type RequiredReading = { at: number; names: Set<string> | null; strict: boolean | null; workflows: boolean | null };

const memo = new Map<string, RequiredReading>();

/** The newest reading of `repo`'s required checks. */
export function recalledRequired(repo: string): RequiredReading | undefined {
  return memo.get(repo);
}

/** Stores a reading; what could not be read (null) keeps what was read before. */
export function rememberRequired(repo: string, at: number, names: Set<string> | null, strict: boolean | null = null, workflows: boolean | null = null): void {
  memo.set(repo, { at, names: names ?? memo.get(repo)?.names ?? null, strict: strict ?? memo.get(repo)?.strict ?? null, workflows: workflows ?? memo.get(repo)?.workflows ?? null });
}
