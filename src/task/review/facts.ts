// The facts a full, final or pre-merge review gets before its first turn (src/task/review/context.ts): what git, GitHub and the
// diff say without a model. The base (merge-base age, what the base branch changed since in the PR's files, conflicts, a stacked
// base PR), the git dependency refs the diff adds and whether each is on its repository's default branch, what the diff removes,
// CI at the head per check, and paths and commands that changed docs and the description name but the head lacks. Each fact is
// computed alone: one that cannot be computed is named under "Not computed" and the rest stand; nothing here ends a review.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Db } from "../../db/index.ts";
import type { Task } from "../contract.ts";
import { loadItems, loadRepos, refKey } from "../../data/mirror/index.ts";
import { loadTrackedRepos } from "../../data/control/index.ts";
import { exec, fixupDir, Git } from "../../github/git.ts";
import { BASE_NAME } from "../../core/rules.ts";
import { ghRepo, knownSlug } from "../../owners.ts";
import { sharedName } from "../../sandbox/command.ts";
import { withoutBotBlocks } from "../../itemtools/server/bot-text.ts";
import { INPUT_DIR } from "../workspace.ts";
import { mapLimit } from "../../async-seq.ts";
import { diffCacheDir, gh } from "./diff.ts";
import { clip, commandsOf, diffFiles, docRefsOf, FILE_EXT, MAX_FILE_LINES, passClaims, pathOf, pinsOf, removalsOf, type DiffFile, type DocCommand, type DocRef, type Pin } from "./facts-diff.ts";

/** Where a review finds the facts file. */
export const FACTS_PATH = `${INPUT_DIR}/facts.md`;
/** How long the facts may take before the review starts without them. */
export const FACTS_MS = 90_000;
/** The most pins whose commits are looked up, failed checks whose job is read, and entries a list shows. */
/** Head files read at once (each read is three git processes). */
const FILE_READS = 8;
const PINS_MAX = 10, JOBS_MAX = 6, LIST_MAX = 20, AGENT_FILES_MAX = 6;

/** The repository cache at the PR's head and its base branch tip. */
export type HeadGit = {
  baseTip: string;
  run(args: string[]): Promise<string>;
  mergeTree(head: string, base: string): Promise<{ clean: boolean; conflicted: string[] }>;
  /** A file's text at the head; null when it is not a readable text file there. */
  file(path: string): Promise<string | null>;
  /** Every file path at the head. */
  tree(): Promise<string[]>;
};

export type FactSources = {
  /** A read of the GitHub REST API (`gh api <path> [--jq <jq>]`): its output, or an error with GitHub's message. */
  api(path: string, jq?: string): Promise<string>;
  /** The repository cache with the PR's head and its base branch fetched; null when it cannot be used. */
  git(repo: string, number: number, head: string, baseRef: string): Promise<HeadGit | null>;
};

export type FactInput = {
  repo: string; number: number; slug: string; head: string; baseRef: string; defaultBranch: string; body: string; diff: string;
  /** GitHub `owner/name` of the tracked repos, lower case: their pins are looked up first. */
  tracked: ReadonlySet<string>;
  now: string;
  /** The review runs on its starter's restricted Task Runner (Task.restricted): pins in private repositories are not looked up. */
  restricted?: boolean;
};

const short = (sha: string): string => sha.slice(0, 8);
const errorOf = (e: unknown): string => clip(String((e as Error)?.message ?? e).split("\n")[0]!.trim(), 200);
const listed = <T>(xs: readonly T[], show: (x: T) => string, max = LIST_MAX): string =>
  `${xs.slice(0, max).map(show).join(", ")}${xs.length > max ? ` and ${xs.length - max} more` : ""}`;
const json = <T>(s: string): T => JSON.parse(s) as T;

// ---- base --------------------------------------------------------------------------------------------------------------

async function baseLines(i: FactInput, g: HeadGit, files: readonly DiffFile[], s: FactSources): Promise<string[]> {
  const out: string[] = [];
  const tip = g.baseTip;
  const mb = (await g.run(["merge-base", i.head, tip])).trim();
  const at = Date.parse((await g.run(["show", "-s", "--format=%cI", mb])).trim());
  const since = Number((await g.run(["rev-list", "--count", `${mb}..${tip}`])).trim());
  const days = Number.isNaN(at) ? null : Math.floor((Date.parse(i.now) - at) / 86_400_000);
  const branch = i.baseRef === i.defaultBranch ? `${i.baseRef} (the default branch)` : `${i.baseRef} (not the default branch ${i.defaultBranch})`;
  out.push(`- Base branch ${branch}. Merge base ${short(mb)}${days !== null ? `, committed ${days} day${days === 1 ? "" : "s"} ago` : ""}; ${i.baseRef} has ${since} commit${since === 1 ? "" : "s"} since (tip ${short(tip)}).`);
  if (since > 0) {
    const prFiles = new Set(files.flatMap((f) => [f.path, f.oldPath]));
    const moved = (await g.run(["diff-tree", "-r", "--name-only", "--no-renames", "-z", mb, tip])).split("\0").filter(Boolean);
    const both = moved.filter((p) => prFiles.has(p));
    if (both.length) {
      out.push(`- Files ${i.baseRef} changed since the merge base that this pull request also changes: ${listed(both, (p) => p)}.`);
      try {
        const log = (await g.run(["--literal-pathspecs", "log", "--no-merges", "--format=%h%x1f%s", "-n", "8", `${mb}..${tip}`, "--", ...both.slice(0, 40)])).split("\n").filter(Boolean);
        if (log.length) out.push(`  Commits there: ${log.map((l) => { const [h, subj = ""] = l.split("\x1f"); return `${h} "${clip(subj, 90)}"`; }).join("; ")}.`);
      } catch (e) { out.push(`  Commits there not read: ${errorOf(e)}.`); }
    } else out.push(`- None of the files ${i.baseRef} changed since the merge base is a file this pull request changes.`);
    try {
      const m = await g.mergeTree(i.head, tip);
      out.push(m.clean ? `- Merges into ${i.baseRef} at ${short(tip)} without conflicts.` : `- Merging into ${i.baseRef} at ${short(tip)} conflicts in: ${listed(m.conflicted, (p) => p)}.`);
    } catch (e) { out.push(`- Conflicts not computed: ${errorOf(e)}.`); }
  }
  if (i.baseRef !== i.defaultBranch) {
    try { out.push(await stackLine(i, s)); } catch (e) { out.push(`- Pull request with ${i.baseRef} as its head not looked up: ${errorOf(e)}.`); }
  }
  return out;
}

/** A stacked pull request's base: the pull request whose head is the base branch, and whether it is merged. */
async function stackLine(i: FactInput, s: FactSources): Promise<string> {
  const owner = i.slug.split("/")[0]!;
  const prs = json<{ number: number; state: string; merged: boolean }[]>(await s.api(`repos/${i.slug}/pulls?head=${encodeURIComponent(`${owner}:${i.baseRef}`)}&state=all&per_page=5`, "[.[] | {number, state, merged: (.merged_at != null)}]"));
  if (!prs.length) return `- No pull request of ${i.slug} has ${i.baseRef} as its head.`;
  return `- Stacked on ${prs.map((p) => `#${p.number} (${p.merged ? "merged" : p.state})`).join(", ")}, whose head is ${i.baseRef}.`;
}

// ---- pins --------------------------------------------------------------------------------------------------------------

/** `private`: not looked up, since `skipPrivate` asked to leave out the commits and pull requests of a private repository. */
export type PinState = { state: "on" | "off" | "missing" | "private"; defaultBranch: string; prs: { number: number; state: string; merged: boolean }[] };

/** Whether `ref` is on the default branch of `slug`; for one that is not, the pull requests that hold it. */
export async function pinState(s: FactSources, slug: string, ref: string, skipPrivate = false): Promise<PinState> {
  const repo = json<{ defaultBranch: string; private: boolean }>(await s.api(`repos/${slug}`, "{defaultBranch: .default_branch, private: .private}"));
  const defaultBranch = repo.defaultBranch;
  if (skipPrivate && repo.private) return { state: "private", defaultBranch, prs: [] };
  let status: string;
  try { status = (await s.api(`repos/${slug}/compare/${encodeURIComponent(defaultBranch)}...${ref}`, ".status")).trim(); }
  catch (e) {
    if (/not found|no commit|404|422/i.test(errorOf(e))) return { state: "missing", defaultBranch, prs: [] };
    throw e;
  }
  if (status === "identical" || status === "behind") return { state: "on", defaultBranch, prs: [] };
  const prs = json<PinState["prs"]>(await s.api(`repos/${slug}/commits/${ref}/pulls`, "[.[] | {number, state, merged: (.merged_at != null)}]"));
  if (prs.length) return { state: "off", defaultBranch, prs };
  // That list leaves out pull requests from forks; a search by the commit finds them.
  const found = json<PinState["prs"]>(await s.api(`search/issues?q=${ref}+repo:${slug}+is:pr`, "[.items[] | {number, state, merged: (.pull_request.merged_at != null)}]"));
  return { state: "off", defaultBranch, prs: found };
}

/** The GitHub repository a submodule path's URL in .gitmodules names, or null. */
function submoduleRepo(gitmodules: string, path: string): string | null {
  for (const block of gitmodules.split(/^\s*\[submodule\b/m)) {
    const p = /^\s*path\s*=\s*(.+?)\s*$/m.exec(block)?.[1];
    const url = /^\s*url\s*=\s*(.+?)\s*$/m.exec(block)?.[1];
    if (p !== path || !url) continue;
    return /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1] ?? null;
  }
  return null;
}

async function pinLines(i: FactInput, pins: Pin[], g: HeadGit | null, s: FactSources): Promise<string[]> {
  const subs = pins.filter((p) => p.kind === "submodule");
  if (subs.length) {
    const mods = g ? await g.file(".gitmodules") : null;
    for (const p of subs) p.repo = (mods && submoduleRepo(mods, p.file)) ?? "";
  }
  const known = pins.filter((p) => p.repo);
  const order = [...known].sort((a, b) => Number(i.tracked.has(b.repo.toLowerCase())) - Number(i.tracked.has(a.repo.toLowerCase())));
  const out: string[] = [];
  const where = (p: Pin): string => `\`${p.file}:${p.line}\` pins ${p.repo} at ${short(p.ref)}`;
  for (const p of order.slice(0, PINS_MAX)) {
    try {
      const st = await pinState(s, p.repo, p.ref, i.restricted);
      if (st.state === "on") out.push(`- ${where(p)}: on ${st.defaultBranch}.`);
      else if (st.state === "private") out.push(`- ${where(p)}: not looked up (a private repository, and this review runs on a restricted runner).`);
      else if (st.state === "missing") out.push(`- ${where(p)}: GitHub has no such commit in ${p.repo}.`);
      else {
        const prs = st.prs.length ? `; it is in ${listed(st.prs, (x) => `${p.repo}#${x.number} (${x.merged ? "merged" : x.state})`, 5)}` : "; no pull request holds it";
        out.push(`- ${where(p)}: NOT on ${st.defaultBranch}${prs}.`);
      }
    } catch (e) { out.push(`- ${where(p)}: not looked up (${errorOf(e)}).`); }
  }
  const over = order.slice(PINS_MAX);
  if (over.length) out.push(`- ${over.length} more pin${over.length === 1 ? "" : "s"} not looked up (over ${PINS_MAX}): ${listed(over, (p) => `\`${p.file}:${p.line}\` ${p.repo} at ${short(p.ref)}`)}.`);
  const unknown = pins.filter((x) => !x.repo);
  if (unknown.length) out.push(`- Submodules moved whose repository is not on GitHub or not in .gitmodules, so not looked up: ${listed(unknown, (p) => `\`${p.file}\` to ${short(p.ref)}`)}.`);
  return out;
}

// ---- removals ----------------------------------------------------------------------------------------------------------

function removalLines(files: readonly DiffFile[]): string[] {
  const r = removalsOf(files);
  const out: string[] = [];
  if (r.testsRemoved.length || r.testsAdded) {
    out.push(`- Tests by name: ${r.testsRemoved.length} removed and not added back, ${r.testsAdded} added.${r.testsRemoved.length ? ` Removed: ${listed(r.testsRemoved, (t) => `${t.file}: ${clip(t.name, 80)}`)}.` : ""}`);
  }
  if (r.itemsRemoved.length) out.push(`- Public items removed and not declared again: ${listed(r.itemsRemoved, (x) => `${x.file}: \`${x.item}\``)}.`);
  if (r.stepsRemoved.length) out.push(`- Workflow steps removed: ${listed(r.stepsRemoved, (x) => `${x.file}: \`${clip(x.step, 100)}\``, 10)}.`);
  for (const a of r.agentLines.slice(0, AGENT_FILES_MAX)) out.push(`- ${a.lines.length} line${a.lines.length === 1 ? "" : "s"} removed from ${a.file} and not added back: ${listed(a.lines, (l) => `"${clip(l, 140)}"`, 8)}.`);
  const more = r.agentLines.slice(AGENT_FILES_MAX);
  if (more.length) out.push(`- Lines also removed from ${more.length} more agent instruction file${more.length === 1 ? "" : "s"}: ${listed(more, (a) => `${a.file} (${a.lines.length})`)}.`);
  return out;
}

// ---- CI ----------------------------------------------------------------------------------------------------------------

type CheckRun = { id: number; name: string; suite: number | null; status: string; conclusion: string | null; url: string | null };
const PASSED = new Set(["success", "neutral"]);
/** A check or status name as the facts show it: names come from the pull request's own workflows. */
const named = (name: string): string => `\`${clip(name, 100)}\``;

async function ciLines(i: FactInput, s: FactSources): Promise<string[]> {
  const read = json<{ total: number; runs: CheckRun[] }>(await s.api(`repos/${i.slug}/commits/${i.head}/check-runs?per_page=100`, "{total: .total_count, runs: [.check_runs[] | {id, name, suite: .check_suite.id, status, conclusion, url: .details_url}]}"));
  // A check run again in the same check suite keeps its newest run; checks of the same name in other suites (another workflow or app) stay apart.
  const bySuite = new Map<string, CheckRun>();
  for (const r of read.runs) { const k = `${r.suite ?? r.id}\u0000${r.name}`; if ((bySuite.get(k)?.id ?? -1) < r.id) bySuite.set(k, r); }
  const runs = [...bySuite.values()].sort((a, b) => a.name.localeCompare(b.name));
  let statuses: { context: string; state: string }[] | null = null, statusError = "";
  try { statuses = json<{ context: string; state: string }[]>(await s.api(`repos/${i.slug}/commits/${i.head}/status`, "[.statuses[] | {context, state}]")); }
  catch (e) { statusError = errorOf(e); }
  const failed = runs.filter((r) => r.status === "completed" && r.conclusion !== null && !PASSED.has(r.conclusion) && r.conclusion !== "skipped");
  const open = runs.filter((r) => r.status !== "completed");
  const passed = runs.filter((r) => r.status === "completed" && PASSED.has(r.conclusion ?? ""));
  const skipped = runs.filter((r) => r.conclusion === "skipped").length;
  const out: string[] = [];
  if (!runs.length && statuses?.length === 0) out.push("- No check runs or commit statuses at the head.");
  const steps = await Promise.all(failed.map(async (r, n) => {
    if (n >= JOBS_MAX || !/\/actions\/runs\/\d+\/job\//.test(r.url ?? "")) return null;
    // `--jq` prints a string result raw, and null as "null".
    try { const step = (await s.api(`repos/${i.slug}/actions/jobs/${r.id}`, '[.steps[]? | select(.conclusion == "failure") | .name][0]')).trim(); return step && step !== "null" ? step : null; } catch { return null; }
  }));
  if (failed.length) out.push(`- Failed (${failed.length}): ${listed(failed.map((r, n) => `${named(r.name)} (${r.conclusion}${steps[n] ? `; first failed step "${clip(steps[n]!, 80)}"` : ""})`), (x) => x)}.`);
  if (open.length) out.push(`- Not finished: ${listed(open, (r) => named(r.name))}.`);
  if (passed.length) out.push(`- Passed (${passed.length}): ${listed(passed, (r) => named(r.name), 25)}${skipped ? `; skipped: ${skipped}` : ""}.`);
  else if (skipped) out.push(`- Skipped: ${skipped}.`);
  if (read.total > read.runs.length) out.push(`- ${read.runs.length} of ${read.total} check runs read.`);
  if (statuses?.length) out.push(`- Commit statuses: ${listed(statuses, (x) => `${named(x.context)} ${x.state}`)}.`);
  if (statuses === null) out.push(`- Commit statuses not read: ${statusError}.`);
  const claims = passClaims(i.body);
  if (claims.length) out.push(`- The description says: ${claims.map((c) => `"${c}"`).join("; ")}.`);
  return out;
}

// ---- docs --------------------------------------------------------------------------------------------------------------

type Tree = { files: Set<string>; dirs: Set<string>; names: Set<string> };
function treeOf(paths: readonly string[]): Tree {
  const files = new Set(paths), dirs = new Set<string>(), names = new Set<string>();
  for (const p of paths) {
    names.add(p.split("/").pop()!);
    for (let k = p.indexOf("/"); k > 0; k = p.indexOf("/", k + 1)) dirs.add(p.slice(0, k));
  }
  return { files, dirs, names };
}

const joinPath = (dir: string, p: string): string => (dir ? `${dir}/${p}` : p);
const dirOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** Whether a named path exists at the head: as written or next to the doc. Null for text that names no path of this repository. */
function pathAt(t: Tree, p: string, where: string): boolean | null {
  const here = where.includes("/") || where.includes(".") ? dirOf(where) : "";
  const cands = [p, ...(here ? [joinPath(here, p)] : [])];
  if (cands.some((c) => t.files.has(c) || t.dirs.has(c))) return true;
  if (!p.includes("/")) return FILE_EXT.test(p) ? t.names.has(p) : null;
  // A path whose first part is no top-level entry here names another repository or a build output: not checked.
  const top = p.split("/")[0]!;
  const local = [top, ...(here ? [joinPath(here, top)] : [])].some((c) => t.files.has(c) || t.dirs.has(c));
  return local ? false : null;
}

type Runners = { scripts?: Set<string> | null; just?: Set<string> | null; make?: Set<string> | null; cargo?: Set<string> | null };

async function runnerNames(kind: DocCommand["runner"], g: HeadGit, t: Tree, have: Runners): Promise<Set<string> | null> {
  const read = async (paths: string[]): Promise<string[]> => (await mapLimit(paths, FILE_READS, (p) => g.file(p))).filter((x): x is string => x !== null);
  const skip = (p: string): boolean => /(^|\/)(node_modules|target|vendor|dist|build)\//.test(p);
  if (kind === "script") {
    if (have.scripts !== undefined) return have.scripts;
    const files = [...t.files].filter((p) => (p === "package.json" || p.endsWith("/package.json")) && !skip(p)).slice(0, 40);
    const names = new Set<string>();
    for (const text of await read(files)) { try { for (const k of Object.keys((json<{ scripts?: object }>(text)).scripts ?? {})) names.add(k); } catch { /* not JSON */ } }
    return (have.scripts = files.length ? names : null);
  }
  if (kind === "just") {
    if (have.just !== undefined) return have.just;
    const text = (await read(["justfile", "Justfile", ".justfile"].filter((p) => t.files.has(p))))[0];
    return (have.just = text === undefined ? null : new Set([...text.matchAll(/^(?:alias\s+)?@?([A-Za-z0-9_-]+)(?:\s+[^:=\n]*)?\s*:(?!=)/gm)].map((m) => m[1]!).concat([...text.matchAll(/^alias\s+([\w-]+)\s*:=/gm)].map((m) => m[1]!))));
  }
  if (kind === "make") {
    if (have.make !== undefined) return have.make;
    const text = (await read(["GNUmakefile", "makefile", "Makefile"].filter((p) => t.files.has(p))))[0];
    // A makefile that includes others or uses pattern rules may define targets this does not see: not checked.
    return (have.make = text === undefined ? null : /^\s*-?include\s|%/m.test(text) ? new Set(["*"]) : new Set([...text.matchAll(/^([A-Za-z0-9_./-]+)\s*:(?!=)/gm)].map((m) => m[1]!)));
  }
  if (kind === "cargo-package") {
    if (have.cargo !== undefined) return have.cargo;
    const files = [...t.files].filter((p) => (p === "Cargo.toml" || p.endsWith("/Cargo.toml")) && !skip(p)).slice(0, 300);
    const names = new Set<string>();
    for (const text of await read(files)) {
      const pkg = /^\s*\[package\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(text)?.[1];
      const name = pkg && /^\s*name\s*=\s*"([^"]+)"/m.exec(pkg)?.[1];
      if (name) names.add(name);
    }
    return (have.cargo = files.length ? names : null);
  }
  return null;
}

const MISSING: Record<Exclude<DocCommand["runner"], "file">, [string, string]> = {
  script: ["no script", "no package.json at the head"], just: ["no recipe", "no justfile at the head"],
  make: ["no target", "no makefile at the head"], "cargo-package": ["no package", "no Cargo.toml at the head"],
};

/** Paths the diff deletes or renames away: a doc that names one names the change, not a path it expects at the head. */
const goneIn = (files: readonly DiffFile[]): Set<string> => new Set(files.flatMap((f) => (f.deleted ? [f.path, f.oldPath] : f.oldPath !== f.path ? [f.oldPath] : [])));

async function docLines(refs: readonly DocRef[], files: readonly DiffFile[], g: HeadGit): Promise<string[]> {
  const t = treeOf(await g.tree());
  const gone = goneIn(files);
  const have: Runners = {};
  const out: string[] = [];
  for (const r of refs) {
    const cmds = commandsOf(r.text);
    const problems: string[] = [];
    if (cmds.length) {
      for (const c of cmds) {
        // A `./` path names this repository even when its directory is missing.
        if (c.runner === "file") { if (gone.has(c.name)) continue; const at = pathAt(t, c.name, r.where); if (at === false || (at === null && r.text.includes(`./${c.name}`))) problems.push(`no file ${c.name}`); continue; }
        const names = await runnerNames(c.runner, g, t, have);
        const [none, file] = MISSING[c.runner];
        if (names === null) problems.push(file);
        else if (!names.has("*") && !names.has(c.name)) problems.push(`${none} "${c.name}"`);
      }
    } else {
      const p = pathOf(r.text);
      if (p && !gone.has(p) && pathAt(t, p, r.where) === false) problems.push("no such path at the head");
    }
    if (problems.length) out.push(`- ${r.where}: \`${clip(r.text, 120)}\`: ${problems.join("; ")}.`);
    if (out.length >= LIST_MAX) break;
  }
  return out;
}

// ---- the file ----------------------------------------------------------------------------------------------------------

/** The facts file of a pull request at its head, or null when no fact applies. */
export async function computeFacts(i: FactInput, s: FactSources): Promise<string | null> {
  const files = diffFiles(i.diff);
  const notComputed: string[] = [];
  const section = async (title: string, lines: () => Promise<string[]> | string[]): Promise<string | null> => {
    try { const l = await lines(); return l.length ? `## ${title}\n\n${l.join("\n")}` : null; }
    catch (e) { notComputed.push(`${title}: ${errorOf(e)}`); return null; }
  };
  let g: HeadGit | null = null;
  try { g = await s.git(i.repo, i.number, i.head, i.baseRef); }
  catch (e) { notComputed.push(`Base, conflicts and doc paths: the repository cache could not be read (${errorOf(e)})`); }
  if (!g && !notComputed.length) notComputed.push("Base, conflicts and doc paths: the repository cache is not available for this repository");
  const skipped = files.filter((f) => f.skipped);
  if (skipped.length) notComputed.push(`Pins, removals and doc paths in files whose diff is over ${MAX_FILE_LINES} lines: ${listed(skipped, (f) => f.path, 10)}`);
  const pins = pinsOf(files);
  const refs = docRefsOf(files, i.body);
  const parts = await Promise.all([
    g ? section("Base", () => baseLines(i, g!, files, s)) : null,
    pins.length ? section("Git dependency pins the diff adds or changes", () => pinLines(i, pins, g, s)) : null,
    section("What the diff removes", () => removalLines(files)),
    section(`CI at ${short(i.head)}`, () => ciLines(i, s)),
    g && refs.length ? section("Paths and commands named but missing at the head", () => docLines(refs, files, g!)) : null,
  ]);
  const kept = parts.filter((p): p is string => p !== null);
  if (!kept.length && !notComputed.length) return null;
  return [
    `# Facts at head ${short(i.head)}`,
    ...kept,
    ...(notComputed.length ? [`## Not computed\n\n${notComputed.map((n) => `- ${n}.`).join("\n")}`] : []),
  ].join("\n\n") + "\n";
}

// ---- production sources ------------------------------------------------------------------------------------------------

const SHA = /^[0-9a-f]{40}$/;
/** The longest one GitHub read may take. */
const API_MS = 30_000;

/**
 * GitHub and git as the facts read them. `owner`: the pull request's GitHub owner, whose read identity every GitHub read uses (a
 * pin's repository may belong to an owner the app is not installed on). `deadline` (epoch ms): no call starts after it, so facts
 * the review stopped waiting for stop reading too.
 */
export function liveSources(owner: string, deadline: number): FactSources {
  const left = (): number => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new Error("out of time");
    return ms;
  };
  return {
    async api(path, jq) {
      const r = await gh(["api", path, ...(jq ? ["--jq", jq] : [])], owner, Math.min(API_MS, left()));
      if (r.code !== 0) throw new Error(r.err.trim().split("\n")[0] || `gh exited ${r.code}`);
      return r.out;
    },
    async git(repo, number, head, baseRef) {
      if (!sharedName(repo) || !BASE_NAME.test(baseRef) || !SHA.test(head)) return null;
      const git = new Git(exec, fixupDir(), repo);
      const { owner: org, name } = ghRepo(repo);
      left();
      const baseTip = await git.fetchBase(org, name, baseRef);
      left();
      await git.fetchPr(org, name, number).catch(() => null);
      if (!(await git.fetchCommit(org, name, head, { timeoutMs: left() }))) throw new Error(`commit ${short(head)} could not be fetched`);
      return {
        baseTip,
        run: async (args) => git.must(args, { timeoutMs: left() }),
        mergeTree: async (h, b) => { left(); return git.mergeTreeOf(h, b); },
        file: async (p) => { left(); const f = await git.file(head, p); return f.ok ? f.content : null; },
        tree: async () => (await git.must(["ls-tree", "-r", "-z", "--name-only", head], { timeoutMs: left() })).split("\0").filter(Boolean),
      };
    },
  };
}

/**
 * A review task's facts at its head, computed once: a later execution of the task (going on after a stop or a restart) gets the
 * facts its first prompt and facts file had. Kept next to the diff cache; an empty file holds "no facts".
 */
export async function cachedFacts(task: Task, compute: () => Promise<string | null>): Promise<string | null> {
  const head = task.headAtStart;
  if (!head) return compute();
  const file = join(diffCacheDir(), task.item.repo, `${task.item.number}-${head}.facts-${task.id}.md`);
  try { return (await readFile(file, "utf8")) || null; } catch { /* not computed yet */ }
  const facts = await compute();
  try {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tmp, facts ?? "");
    await rename(tmp, file);
  } catch { /* the next execution computes them again */ }
  return facts;
}

/**
 * The facts of a review task's pull request at its head, or null. Only for a pull request the mirror knows with its base branch,
 * in a repo whose default branch it knows: other items have nothing to compute against. `diff` reads the PR's diff at the head
 * (only once those are known). Facts that take longer than FACTS_MS, the diff's read included, are left out; nothing here fails
 * the review.
 */
export async function reviewFacts(db: Db, task: Task, diff: () => Promise<string | null>, sources: (owner: string, deadline: number) => FactSources = liveSources, now = () => new Date().toISOString()): Promise<string | null> {
  const head = task.headAtStart;
  if (!head) return null;
  const deadline = Date.now() + FACTS_MS;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => { timer = setTimeout(() => r(null), FACTS_MS); });
  try { return await Promise.race([factsAtHead(db, task, head, diff, sources, deadline, now), late]); }
  catch { return null; }
  finally { clearTimeout(timer); }
}

/** The facts reviewFacts waits for. */
async function factsAtHead(db: Db, task: Task, head: string, diff: () => Promise<string | null>, sources: (owner: string, deadline: number) => FactSources, deadline: number, now: () => string): Promise<string | null> {
  const { repo, number } = task.item;
  const [rows, repos] = await Promise.all([loadItems(db, [task.item], "full"), loadRepos(db, { names: [repo] })]);
  const row = rows.get(refKey(repo, number));
  const defaultBranch = repos.get(repo)?.default_branch;
  const slug = knownSlug(repo);
  if (row?.kind !== "pr" || !row.base_ref || !defaultBranch || !slug) return null;
  const text = await diff();
  if (text === null) return null;
  const tracked = new Set([...(await loadTrackedRepos(db)).keys()].map((n) => knownSlug(n)?.toLowerCase()).filter((x): x is string => !!x));
  const input: FactInput = { repo, number, slug, head, baseRef: row.base_ref, defaultBranch, body: withoutBotBlocks(row.body), diff: text, tracked, now: now(), restricted: task.restricted === true };
  return await computeFacts(input, sources(slug.split("/")[0]!, deadline));
}
