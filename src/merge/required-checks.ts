// The checks each repo's default branch requires (its rules and branch protection), and whether they must have run on a branch that
// is up to date with it, as the merge train last read them from GitHub (src/merge/train/ci.ts rulesOf). Process memory: a merge pass gives
// it what the repo's train marks kept of an earlier process (pass.ts), and any other process that has not read them has none.

/** How long a reading serves the train before it reads the rules again: rules change rarely. */
export const REQUIRED_KEEP_MS = 10 * 60_000;

/**
 * `names`: the required checks, null while they were never read. `strict`: the rules require branches to be up to date
 * before merging (a ruleset's strict required-checks policy, classic protection's `strict`, or classic required checks whose
 * `strict` cannot be read), or allow no merge commits; null while it was never read in full. `workflows`: a ruleset requires a workflow of another repo, so GitHub runs it on every PR; null while it was never read. `full`: every part of this reading
 * was answered; otherwise `names` holds those read before too, since a part that failed may require more. `unknown`: a part failed and
 * none before was full, so checks may be required that `names` lacks, and no tip counts as green. `hidden`: classic protection requires checks,
 * or may, and GitHub does not show the app which.
 */
export type RequiredReading = { at: number; names: Set<string> | null; strict: boolean | null; workflows: boolean | null; full?: boolean; unknown?: boolean; hidden?: boolean };

const memo = new Map<string, RequiredReading>();

/** The newest reading of `repo`'s required checks. */
export function recalledRequired(repo: string): RequiredReading | undefined {
  return memo.get(repo);
}

/** Stores a reading; what could not be read (null) keeps what was read before. `kept`: it is a full one of an earlier process, read again at once. */
export function rememberRequired(repo: string, at: number, names: Set<string> | null, strict: boolean | null = null, workflows: boolean | null = null, full = true, o: { hidden?: boolean; kept?: boolean } = {}): void {
  const was = memo.get(repo), had = was?.names;
  memo.set(repo, {
    at, full, names: names && had && !full ? new Set([...had, ...names]) : names ?? had ?? null, strict: strict ?? was?.strict ?? null, workflows: workflows ?? was?.workflows ?? null,
    unknown: !full && !o.kept && (was?.unknown ?? true), hidden: !!o.hidden || (!full && !!was?.hidden),
  });
}
