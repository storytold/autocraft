// The repairs of an entry's merge in a red car (src/train/car-mend.ts) as the CLI shows them: what each came to, or that it is under way;
// and which of their entries went out meanwhile.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import type { CarMend, Job } from "../../train/types.ts";

const json = <T>(text: unknown): T => JSON.parse(String(text)) as T;

/** A repair as stored, with the PR of its entry. `result` null: it is under way. */
export type StoredMend = { key: string; requestedAt: number; pr: number | null; sha: string | null; input: Extract<Job, { kind: "car mend" }>["input"]; result: CarMend | null };

/** The newest `n` repairs of the repo, newest first, with the PRs of their entries. Their keys begin with their kind (src/train/view.ts jobKey). 2 statements. */
export async function lastMends(db: Db, repo: string, n: number): Promise<StoredMend[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("train_jobs").select(["key", "requested_at", "input", "result"]).where("repo", "=", repo).where("key", ">=", "car mend:").where("key", "<", "car mend;")
    .orderBy("requested_at", "desc").limit(n), { label: "train.mends" });
  const input = rows.map((r) => json<StoredMend["input"]>(r.input));
  const ids = [...new Set(input.map(({ entry }) => entry))];
  const entries = ids.length ? await q.all(q.k.selectFrom("train_entries").select(["id", "pr", "sha"]).where("repo", "=", repo).where("id", "in", ids), { label: "train.mendEntries" }) : [];
  const byId = new Map(entries.map((e) => [Number(e.id), e]));
  return rows.map((r, i) => {
    const one = input[i]!, e = byId.get(one.entry);
    return { key: String(r.key), requestedAt: Number(r.requested_at), pr: e ? Number(e.pr) : null, sha: e ? String(e.sha) : null, input: one, result: r.result === null ? null : json<CarMend>(r.result) };
  });
}

/** Those of these entries that are out of the train. 1 statement. */
export async function entriesOut(db: Db, repo: string, ids: readonly number[]): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("train_entries").select("id").where("repo", "=", repo).where("state", "=", "out").where("id", "in", [...new Set(ids)]), { label: "train.mendOut" });
  return new Set(rows.map((r) => Number(r.id)));
}

const minutes = (ms: number): string => `${Math.max(0, Math.round(ms / 60_000))} min`;

/** One repair in a few lines: the PR, the car, what failed, and the repair with its changed lines or why there is none. */
export function mendText(m: StoredMend, now: number): string {
  const who = m.pr === null ? `entry ${m.input.entry}` : `#${m.pr} (${(m.sha ?? "").slice(0, 7)})`;
  const head = `${new Date(m.requestedAt).toISOString().slice(0, 16).replace("T", " ")} ${who} in the car at ${m.input.tip.slice(0, 7)}: ${m.input.signature.split("\n").filter(Boolean).join("; ")}`;
  const r = m.result;
  if (!r) return `${head}\n  under way for ${minutes(now - m.requestedAt)}`;
  const took = `${minutes(r.at - m.input.verdictAt)} from the verdict to the result${r.task === null ? "" : `, task ${r.task}`}`;
  if (!r.mended) return `${head}\n  no repair: ${r.why}${r.lines === undefined ? "" : ` (${r.lines} changed lines)`}; ${took}`;
  return `${head}\n  repaired in ${r.lines} changed lines: ${r.commit} onto ${r.base.slice(0, 7)}${r.branch ? ` on ${r.remote ?? ""}:${r.branch}` : ""}; ${took}\n${r.diff.split("\n").map((line) => `    ${line}`).join("\n")}`;
}
