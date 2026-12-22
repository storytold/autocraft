// The posted-text lint of a review's report: every text AutoCraft would post from it (the summary, findings, the recommendation,
// the question and its options, an investigation's root cause, fix, steps tried, question and reasons, its reproduction commands and
// outputs and its test, and the conflicts the item page shows) may not name the reference folder, the maintainers'
// documents or a reference page, quote the repo's reference documentation, repeat an owner statement the prompt showed, or (for a
// repo with reference documentation and for words, not code) refer to outside documentation, which Jev and then Haiku judge.
// Problems go back to the session as one fix turn; what is left after it is removed from the report, and when the fix turn gives
// no report (its call withdrawn or lost), the refused texts are removed from the report as it was (src/task/session.ts turns). A
// finding's file and line must be a line of a file at a head the review read: one that is not goes back with the texts, and a
// location the fix turn left is removed, so a follow-up issue never points at a place that does not exist (src/effects/followups.ts);
// the finding keeps it apart (Finding.cited), only to tell which file and which part of the item it is about.
import type { Db } from "../../db/index.ts";
import { loadSteerRecord } from "../../data/task/index.ts";
import { exec, fixupDir, Git } from "../../github/git.ts";
import { knownOwner } from "../../owners.ts";
import { defaultSemanticDeps, referenceProblems, statementProblems, type PublicText, type SemanticDeps } from "../../reference-lint.ts";
import { referenceDir } from "../../reference.ts";
import type { SessionReport, Task, TextProblem } from "../contract.ts";

type Raw = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? v as Raw : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** The texts of a report that are posted or shown, each with its place in the report (`findings.2.detail`). */
export function reportTexts(report: SessionReport): PublicText[] {
  const r = report as SessionReport & Raw;
  const out: PublicText[] = [];
  const add = (field: string, v: unknown, code = false): void => { const s = str(v); if (s) out.push({ field, text: s, ...(code && { code }) }); };
  add("summary", r.summary);
  // A suggested change is code: it gets the checks code gets, not the outside documentation one.
  list(r.findings).forEach((f, i) => { add(`findings.${i}.title`, obj(f)?.title); add(`findings.${i}.detail`, obj(f)?.detail); add(`findings.${i}.fix`, obj(f)?.fix); add(`findings.${i}.suggestion.code`, obj(obj(f)?.suggestion)?.code, true); });
  add("checked", r.checked);
  add("recommendation.text", obj(r.recommendation)?.text);
  const q = obj(r.question);
  add("question.text", q?.text);
  list(q?.options).forEach((o, i) => add(`question.options.${i}.label`, obj(o)?.label));
  list(r.conflicts).forEach((c, i) => add(`conflicts.${i}.reason`, obj(c)?.reason));
  // An investigation's words are posted with the review and in the status comment. Its commands, outputs and test go into the
  // status comment fenced: as code, they get the reference folder, reference quote and owner statement checks, not the outside
  // documentation one.
  const inv = obj(r.investigation);
  const cause = obj(inv?.rootCause);
  add("investigation.rootCause.text", cause?.text);
  list(cause?.locations).forEach((l, i) => add(`investigation.rootCause.locations.${i}.evidence`, obj(l)?.evidence));
  for (const k of ["fix", "question", "fixedBy", "reason"]) add(`investigation.${k}`, inv?.[k]);
  list(inv?.tried).forEach((s, i) => add(`investigation.tried.${i}`, s));
  list(inv?.reproduction).forEach((s, i) => { add(`investigation.reproduction.${i}.command`, obj(s)?.command, true); add(`investigation.reproduction.${i}.output`, obj(s)?.output, true); });
  const test = obj(inv?.test);
  for (const k of ["path", "command", "content", "output"]) add(`investigation.test.${k}`, test?.[k], true);
  return out;
}

export type ReviewLintDeps = {
  dir(repo: string): Promise<string | undefined>;
  semantic(db: Db, ref: string, login: string | null): SemanticDeps;
  /**
   * The heads the review read: the task's head and, for a review steered to later pushes, the heads of those pushes. None when the
   * steer record cannot be read: a location may be of a pushed head nobody can name, so none is refused.
   */
  heads(db: Db, task: Task, runId: number | undefined): Promise<string[]>;
  /**
   * The most lines `path` has at any of `heads`, so a line any head has counts; null when every head was read and none has it;
   * undefined when it cannot be told (a head or the file at one cannot be read), so the location is not refused.
   */
  lines(repo: string, heads: readonly string[], path: string): Promise<number | null | undefined>;
};

const lineCount = (text: string): number => (text === "" ? 0 : text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length);

/** A finding's file as findingsOf (src/task/kinds/review.ts) keeps it: whitespace collapsed, at most 300 characters, no leading /work/src/ or ./. */
export const findingPath = (v: unknown): string =>
  (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 300) : "").replace(/^\/?work\/src\//, "").replace(/^\.?\//, "");

export const reviewLintDeps: ReviewLintDeps = {
  dir: referenceDir,
  semantic: (db, ref, login) => defaultSemanticDeps(db, ref, login ? { fallbackLogin: login } : {}),
  async heads(db, task, runId) {
    const steer = runId === undefined ? null : await loadSteerRecord(db, runId).catch(() => undefined);
    if (steer === undefined) return [];
    return [...new Set([task.headAtStart, ...(steer?.earlier ?? []), steer?.to].filter((h): h is string => !!h))];
  },
  async lines(repo, heads, path) {
    const owner = knownOwner(repo);
    if (!owner || !heads.length) return undefined;
    try {
      const g = new Git(exec, fixupDir(), repo);
      await g.init();
      let most: number | null = null;
      for (const head of heads) {
        if (!(await g.fetchCommit(owner, repo, head))) return undefined;
        const t = await g.git(["ls-tree", head, "--", path]);
        if (t.code !== 0) return undefined;
        if (!t.stdout.trim()) continue;
        const f = await g.file(head, path);
        if (!f.ok) return undefined;
        most = Math.max(most ?? 0, lineCount(f.content));
      }
      return most;
    } catch {
      return undefined;
    }
  },
};

/** The findings whose file, or line, is not in the tree at the heads the review read: field `findings.N.file`. */
export async function locationProblems(task: Task, report: SessionReport, heads: readonly string[], d: Pick<ReviewLintDeps, "lines">): Promise<TextProblem[]> {
  const findings = list((report as SessionReport & Raw).findings);
  if (!heads.length || !findings.length) return [];
  const counts = new Map<string, Promise<number | null | undefined>>();
  const count = (path: string) => counts.get(path) ?? counts.set(path, d.lines(task.item.repo, heads, path)).get(path)!;
  const at = heads.map((h) => h.slice(0, 7)).join(" or ");
  const out: TextProblem[] = [];
  for (const [i, f] of findings.entries()) {
    const o = obj(f);
    // The path checked is the one the item keeps.
    const file = findingPath(o?.file);
    if (!file) continue;
    const line = typeof o?.line === "number" && Number.isInteger(o.line) && o.line > 0 ? o.line : undefined;
    const n = await count(file);
    if (n === undefined) continue;
    const where = line ? `${file}:${line}` : file;
    // The session is not asked to leave the location out itself: the finding would lose what stripReview keeps of it (Finding.cited).
    if (n === null || (line !== undefined && line > n)) {
      out.push({ field: `findings.${i}.file`, text: where, message: `${where} does not exist at ${at}${n !== null ? ` (the file has ${n} lines)` : ""}. Name a file and line that exist there; when there is none, leave file and line as they are: AutoCraft removes them and keeps the finding.` });
    }
  }
  return out;
}

/** The problems of a review report's public texts; the model checks (Jev, Haiku) only for a repo with reference documentation; Haiku on a shared Task Runner first, else on the session runner's user's (`login`). */
export async function lintReview(db: Db, task: Task, report: SessionReport, o: { stage: "first" | "fix"; statements: string[]; login: string | null; runId?: number }, d: ReviewLintDeps = reviewLintDeps): Promise<TextProblem[]> {
  const places = await locationProblems(task, report, await d.heads(db, task, o.runId), d);
  const texts = reportTexts(report);
  if (!texts.length) return places;
  // Conflict reasons are shown to staff only, never posted, so they may name what a statement said.
  const own = statementProblems(texts.filter((t) => !t.field.startsWith("conflicts.")), o.statements.map((text) => ({ text })));
  const dir = await d.dir(task.item.repo);
  const ref = await referenceProblems(texts, dir, dir ? d.semantic(db, `${task.item.repo}#${task.item.number}`, o.login) : undefined, { stage: o.stage, otherProblems: own.length });
  const seen = new Set<string>();
  return [...ref, ...own, ...places].filter((p) => !seen.has(p.field) && !!seen.add(p.field)).map((p) => ({ field: p.field, message: p.message, text: p.text ?? "" }));
}

/**
 * The report without the texts the fix turn left: a summary, what was checked, or a finding's detail or fix is emptied, its
 * suggested change dropped, a finding whose title is refused is dropped, a finding whose location is refused keeps its text
 * without file, line and suggested change (the refused file and line stay in `cited`, which nothing posts), a recommendation keeps its
 * commands as its text, an option or a conflict is dropped, and a question's text is emptied, so the review kind fails the try as one
 * with no readable question.
 */
export function stripReview(report: SessionReport, problems: TextProblem[]): SessionReport {
  const bad = new Set(problems.map((p) => p.field));
  if (!bad.size) return report;
  const r = structuredClone(report) as SessionReport & Raw;
  if (bad.has("summary")) r.summary = "";
  if (bad.has("checked")) r.checked = "";
  if (Array.isArray(r.findings)) {
    r.findings = (r.findings as unknown[]).flatMap((f, i) => {
      const x = obj(f);
      if (!x || bad.has(`findings.${i}.title`)) return [];
      const { suggestion, ...rest } = x;
      const kept: Raw = { ...rest, ...(bad.has(`findings.${i}.detail`) && { detail: "" }), ...(bad.has(`findings.${i}.fix`) && { fix: "" }), ...(suggestion !== undefined && !bad.has(`findings.${i}.suggestion.code`) && { suggestion }) };
      if (!bad.has(`findings.${i}.file`)) return [kept];
      const { file, line, suggestion: _suggestion, ...unplaced } = kept;
      return [{ ...unplaced, cited: { file, line } }];
    }) as SessionReport["findings"];
  }
  const rec = obj(r.recommendation);
  if (rec && bad.has("recommendation.text")) {
    const c = rec.commands ?? rec.command;
    r.recommendation = { ...rec, text: Array.isArray(c) ? c.filter((x) => typeof x === "string").join(", ") : typeof c === "string" ? c : "" } as SessionReport["recommendation"];
  }
  const q = obj(r.question);
  if (q) {
    r.question = {
      ...q, ...(bad.has("question.text") && { text: "" }),
      ...(Array.isArray(q.options) && { options: (q.options as unknown[]).filter((_o, i) => !bad.has(`question.options.${i}.label`)) }),
    } as SessionReport["question"];
  }
  if (Array.isArray(r.conflicts)) r.conflicts = (r.conflicts as unknown[]).filter((_c, i) => !bad.has(`conflicts.${i}.reason`));
  // An investigation's refused text is emptied: one its verdict needs then fails the try, as a question without text does. A
  // reproduction step whose command is refused is dropped, a refused output is not shown, and a refused test path, command or
  // content fails a confirmed investigation.
  for (const field of bad) if (field.startsWith("investigation.")) emptyAt(r, field.split("."));
  return r;
}

/** Empties the text at `path` (field names and list indexes) of a report, when it is there. */
function emptyAt(r: Raw, path: string[]): void {
  let at: unknown = r;
  for (const k of path.slice(0, -1)) at = Array.isArray(at) ? at[Number(k)] : obj(at)?.[k];
  const last = path.at(-1)!;
  if (Array.isArray(at)) { if (typeof at[Number(last)] === "string") at[Number(last)] = ""; } else if (obj(at) && typeof obj(at)![last] === "string") obj(at)![last] = "";
}
