// Which labels each open item should get, using the label stage's priority decisions.
import { labelsToAdd } from "../core/item-rules.ts";
import { forRun, settleRows, type ClsRow } from "./settled.ts";
import { isTypeLabel, PRIORITY_LABELS, sameLabel } from "./set.ts";
import { listItems, openItemKeys } from "../data/mirror/index.ts";
import type { ItemOf } from "../data/mirror/types.ts";
import { loadOwnIntegration } from "../data/merge/index.ts";
import { listQuietPrs } from "../data/security/index.ts";
import { loadLabelVerdicts, loadPriorities } from "../data/triage/index.ts";
import type { Db } from "../db/index.ts";
import { loadTriage } from "../triage/select.ts";

export type PlanStatus = "add" | "already" | "unsettled" | "conflict";
export type PlanRow = {
  number: number; kind: string; url: string; status: PlanStatus;
  settled: string; existing: string[]; add: string[]; note: string;
};
export type PlanCounts = { toAdd: number; already: number; unsettled: number; conflicts: number };

export const planLabels = async (db: Db, repo: string, runId?: string): Promise<PlanRow[]> => (await planLabelsOf(db, [repo], runId)).get(repo) ?? [];

const isPriority = (label: string): boolean => PRIORITY_LABELS.some(({ name }) => sameLabel(label, name));

/** Build the label plans for all requested repos together. */
export async function planLabelsOf(db: Db, repos: string[], runId?: string): Promise<Map<string, PlanRow[]>> {
  const [listed, own, quiet, cls, rated] = await db.together(() => Promise.all([
    listItems(db, { repos, states: ["OPEN"], inScope: true }, "labels"), loadOwnIntegration(db, repos), listQuietPrs(db), loadLabelVerdicts(db, repos, runId),
    loadPriorities(db, openItemKeys({ repos, kind: "pr" })),
  ]));
  const items = listed.map((item) => ({ item, key: `${item.repo}#${item.number}` as const, existing: labelNames(item.labels) }))
    .filter(({ key }) => !own.has(key));
  // Reuse the apply stage's rules for current ratings, classifier flags, and labels that a person removed.
  const pending = items.filter(({ key, existing }) => rated.has(key) && !quiet.has(key) && !existing.some(isPriority));
  const priorityByItem = new Map<string, string>();
  for (const { facts, actions } of await loadTriage(db, { refs: pending.map(({ key }) => key), run: runId })) {
    const add = actions.find(({ kind }) => kind === "label")?.params?.add as string[] | undefined;
    const priority = add?.find(isPriority);
    if (priority) priorityByItem.set(`${facts.repo}#${facts.number}`, priority);
  }
  const out = new Map<string, PlanRow[]>();
  for (const { item, key, existing } of items) {
    const row = planOf(item, existing, cls.get(key) ?? [], quiet.has(key), runId, priorityByItem.get(key) ?? null);
    (out.get(item.repo) ?? out.set(item.repo, []).get(item.repo)!).push(row);
  }
  return out;
}

function labelNames(labels: ItemOf<"labels">["labels"]): string[] {
  try {
    return (JSON.parse(labels ?? "[]") as unknown[]).map(String);
  } catch {
    return [];
  }
}

function planOf(it: ItemOf<"labels">, existing: string[], rows: ClsRow[], quiet: boolean, runId: string | undefined, priority: string | null): PlanRow {
  const settled = settleRows(forRun(rows, runId));
  const s = settled && quiet ? { ...settled, security: false } : settled;
  const add = labelsToAdd(s, existing, priority) ?? [];
  const row = { number: it.number, kind: it.kind, url: it.url ?? "", settled: s?.type ?? "", existing, add, note: "" };
  if (!s) return { ...row, status: add.length ? "add" : "unsettled" };
  const other = existing.filter((l) => isTypeLabel(l) && !sameLabel(l, s.type));
  if (other.length) return { ...row, status: add.length ? "add" : "conflict", note: `has ${other.join(", ")}` };
  return { ...row, status: add.length ? "add" : "already" };
}

export function countPlan(rows: PlanRow[]): PlanCounts {
  const n = (s: PlanStatus) => rows.filter((r) => r.status === s).length;
  return { toAdd: n("add"), already: n("already"), unsettled: n("unsettled"), conflicts: n("conflict") };
}

const csvCell = (s: string | number) => (/[",\n]/.test(String(s)) ? `"${String(s).replace(/"/g, '""')}"` : String(s));
export function planCsv(repo: string, rows: PlanRow[]): string {
  const lines = [["repo", "number", "kind", "status", "settled_type", "existing_labels", "labels_to_add", "note", "url"].join(",")];
  for (const r of rows) lines.push([repo, r.number, r.kind, r.status, r.settled, r.existing.join("|"), r.add.join("|"), r.note, r.url].map(csvCell).join(","));
  return lines.join("\n") + "\n";
}
