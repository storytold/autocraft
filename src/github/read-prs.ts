// One read of many PRs of a repo: aliased queries of a few PRs each. A query that fails says nothing about its PRs, so it is asked again
// in halves, and what could not be read is named with its error: a caller never takes a PR that was not read for one that is gone.
import type { Querier } from "../mirror.ts";
import { ghRepo } from "../owners.ts";
import { isRateLimited } from "./unsent.ts";

/** Failed queries in a row after which a read asks no more: GitHub is out, and what is left counts as not read. One PR among 100 that fails every query it is in takes 9. */
const FAILED_QUERIES_MAX = 10;

/**
 * `got`: each PR GitHub returned, with the time its query went out. `missing`: PRs GitHub answered twice that it does not have.
 * `failed`: PRs whose query failed, with the error. `limit`: GitHub's rate limit ended the read; the PRs not read then are in no list.
 */
export type PrsRead<T> = { got: Map<number, { pr: T; at: string }>; missing: number[]; failed: Map<number, unknown>; limit?: { error: unknown } };

/** Reads the selection `fields` of PRs `numbers` of `repo`, `size` of them per query. */
export async function readPrs<T extends object>(client: Querier, repo: string, numbers: readonly number[], fields: string, size: number, now: () => Date = () => new Date()): Promise<PrsRead<T>> {
  const out: PrsRead<T> = { got: new Map(), missing: [], failed: new Map() };
  const chunksOf = (all: readonly number[]): number[][] => Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));
  let failures = 0;
  let last: unknown = null;
  const read = async (all: readonly number[]): Promise<number[]> => {
    const absent: number[] = [];
    const alone = new Set<number>();
    const queue = chunksOf(all);
    while (queue.length) {
      const part = queue.shift()!;
      if (failures >= FAILED_QUERIES_MAX) { for (const n of part) out.failed.set(n, last); continue; }
      const at = now().toISOString();
      try {
        const data = (await client.query(prsQuery(part, fields), { ...ghRepo(repo) })) as { repository?: Record<string, T | null> | null } | null;
        if (!data?.repository) throw new Error("GitHub returned no repository");
        failures = 0;
        for (const n of part) {
          const pr = data.repository[`pr${n}`];
          if (pr) out.got.set(n, { pr, at }); else absent.push(n);
        }
      } catch (error) {
        if (isRateLimited(error)) { out.limit = { error }; return []; }
        failures++;
        last = error;
        const half = Math.ceil(part.length / 2);
        if (part.length > 1) queue.unshift(part.slice(0, half), part.slice(half));
        else if (!alone.has(part[0]!)) { alone.add(part[0]!); queue.unshift(part); }
        else out.failed.set(part[0]!, error);
      }
    }
    return absent;
  };
  const absent = await read([...new Set(numbers)]);
  // GitHub also leaves out a PR it has for a moment: only a second answer says it is not there.
  if (absent.length && !out.limit) out.missing = await read(absent);
  return out;
}

export const prsQuery = (numbers: readonly number[], fields: string): string => `query($owner: String!, $name: String!) {
  rateLimit { cost remaining resetAt }
  repository(owner: $owner, name: $name) {${numbers.map((n) => `
    pr${n}: pullRequest(number: ${n}) { ${fields} }`).join("")}
  }
}`;
