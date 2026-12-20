// What a pull request's diff alone says before its review (src/task/review/facts.ts): the git dependency refs it adds or changes,
// the tests, public items, workflow steps and agent-instruction lines it removes, and the paths and commands its changed docs and
// description name. Simple patterns by file type, for any language: a lead for the review to judge, never a finding by itself.
import { isTestPath, splitDiff } from "./diff.ts";

type Side = "old" | "new";
type Line = { t: " " | "-" | "+"; s: string; n: number };
/**
 * One file of a diff: its paths and its hunks' lines, each with its line number on its own side. `skipped`: the file's diff is over
 * MAX_FILE_LINES, so it has no hunks and no pattern reads it.
 */
export type DiffFile = { path: string; oldPath: string; deleted: boolean; skipped: boolean; hunks: Line[][] };

/** Diff lines of one file above which its patterns are not read (a generated or vendored file). */
export const MAX_FILE_LINES = 20_000;

/** The diff's files with their hunk lines; a submodule or binary file has its header lines only. */
export function diffFiles(text: string): DiffFile[] {
  return splitDiff(text).map((f) => {
    const deleted = f.head.some((l) => l.startsWith("deleted file mode"));
    if (f.body.length > MAX_FILE_LINES) return { path: f.path, oldPath: f.oldPath, deleted, skipped: true, hunks: [] };
    const hunks: Line[][] = [];
    let cur: Line[] | null = null, o = 0, n = 0;
    for (const l of f.body) {
      const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
      if (h) { cur = []; hunks.push(cur); o = Number(h[1]); n = Number(h[2]); continue; }
      if (!cur) continue;
      const t = l[0];
      if (t === "-") cur.push({ t, s: l.slice(1), n: o++ });
      else if (t === "+") cur.push({ t, s: l.slice(1), n: n++ });
      else if (t === " ") { cur.push({ t, s: l.slice(1), n: n }); o++; n++; }
    }
    return { path: f.path, oldPath: f.oldPath, deleted, skipped: false, hunks };
  });
}

const changed = (side: Side): Line["t"] => (side === "old" ? "-" : "+");
const sideLines = (h: Line[], side: Side): Line[] => h.filter((l) => l.t === " " || l.t === changed(side));
const fileOf = (f: DiffFile, side: Side): string => (side === "old" ? f.oldPath : f.path);

// ---- pins --------------------------------------------------------------------------------------------------------------

/** A git dependency ref the diff adds or changes: where, the GitHub repository (`owner/name`, empty for a submodule until .gitmodules names it) and the commit. */
export type Pin = { file: string; line: number; kind: "cargo" | "npm" | "action" | "submodule" | "go" | "git-url"; repo: string; ref: string };

const GH_REPO = String.raw`([\w.-]+/[\w.-]+?)(?:\.git)?`;
const CARGO_LOCK = new RegExp(String.raw`source\s*=\s*"git\+https://github\.com/${GH_REPO}(?:\?[^#"]*)?#([0-9a-f]{40})"`);
const CARGO_GIT = new RegExp(String.raw`\bgit\s*=\s*"https://github\.com/${GH_REPO}/?"`);
const CARGO_REV = /\brev\s*=\s*"([0-9a-f]{7,40})"/;
const NPM_REF = new RegExp(String.raw`"(?:github:|git\+https://github\.com/|git\+ssh://git@github\.com[:/]|https://github\.com/)?${GH_REPO}#([0-9a-f]{7,40})"`);
const ACTION = /\buses:\s*["']?([\w.-]+\/[\w.-]+)(?:\/[^@\s"']*)?@([0-9a-f]{40})\b/;
const GO_PSEUDO = /^\s*(?:require\s+)?github\.com\/([\w.-]+\/[\w.-]+)(?:\/\S*)?\s+v\S*?-\d{14}-([0-9a-f]{12})\b/;
const GIT_URL = new RegExp(String.raw`git\+https://github\.com/${GH_REPO}@([0-9a-f]{7,40})\b`);
const SUBMODULE = /^Subproject commit ([0-9a-f]{40})/;

/** The pin line `at` of a hunk side's `lines` holds in `path` (a multi-line Cargo table names its git URL above its rev). */
function pinOf(path: string, lines: readonly Line[], at: number): Pick<Pin, "kind" | "repo" | "ref"> | null {
  const s = lines[at]!.s;
  const base = path.split("/").pop() ?? path;
  let m: RegExpExecArray | null;
  if (base === "Cargo.lock") return (m = CARGO_LOCK.exec(s)) ? { kind: "cargo", repo: m[1]!, ref: m[2]! } : null;
  if (base === "Cargo.toml") {
    const rev = CARGO_REV.exec(s);
    if (!rev) return null;
    const here = CARGO_GIT.exec(s);
    if (here) return { kind: "cargo", repo: here[1]!, ref: rev[1]! };
    // A `[dependencies.x]` table: its git key is above the rev, under the same header.
    for (let i = at - 1; i >= 0 && i >= at - 10; i--) {
      if (/^\s*\[/.test(lines[i]!.s)) break;
      const g = CARGO_GIT.exec(lines[i]!.s);
      if (g) return { kind: "cargo", repo: g[1]!, ref: rev[1]! };
    }
    return null;
  }
  if (base === "package.json") return (m = NPM_REF.exec(s)) ? { kind: "npm", repo: m[1]!, ref: m[2]! } : null;
  if (/\.ya?ml$/.test(base)) return (m = ACTION.exec(s)) ? { kind: "action", repo: m[1]!, ref: m[2]! } : null;
  if (base === "go.mod") return (m = GO_PSEUDO.exec(s)) ? { kind: "go", repo: m[1]!, ref: m[2]! } : null;
  if ((m = SUBMODULE.exec(s))) return { kind: "submodule", repo: "", ref: m[1]! };
  return (m = GIT_URL.exec(s)) ? { kind: "git-url", repo: m[1]!, ref: m[2]! } : null;
}

/**
 * The git dependency refs the diff's added lines name that its removed lines do not (a moved line is no change), one per repository
 * and commit, in diff order. A Cargo.toml rev and the Cargo.lock commit it resolves to count once (the lock's full id is kept).
 */
export function pinsOf(files: readonly DiffFile[]): Pin[] {
  const out: Pin[] = [];
  for (const f of files) {
    const removed = new Set<string>();
    for (const h of f.hunks) {
      const old = sideLines(h, "old");
      old.forEach((l, i) => { if (l.t === "-") { const p = pinOf(f.oldPath, old, i); if (p) removed.add(`${p.repo.toLowerCase()}@${p.ref}`); } });
    }
    for (const h of f.hunks) {
      const now = sideLines(h, "new");
      now.forEach((l, i) => {
        if (l.t !== "+") return;
        const p = pinOf(f.path, now, i);
        if (p && !removed.has(`${p.repo.toLowerCase()}@${p.ref}`)) out.push({ file: f.path, line: l.n, ...p });
      });
    }
  }
  const kept: Pin[] = [];
  for (const p of out) {
    const same = kept.findIndex((k) => k.repo.toLowerCase() === p.repo.toLowerCase() && (k.ref.startsWith(p.ref) || p.ref.startsWith(k.ref)) && k.kind !== "submodule");
    if (same < 0) kept.push(p);
    else if (p.ref.length > kept[same]!.ref.length) kept[same] = p;
  }
  return kept;
}

// ---- removals ----------------------------------------------------------------------------------------------------------

/** An attribute or annotation that marks the next function a test. */
const TEST_MARK = /^\s*(?:#\[(?:[\w:]+::)?(?:test|rstest|test_case|quickcheck|proptest)\b|@(?:Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate)\b|\[(?:Fact|Theory|Test|TestMethod|TestCase|DataTestMethod)\b)/;
/** Lines that may sit between a test mark and its function: more attributes, annotations, comments and blank lines. */
const BETWEEN = /^\s*(?:#\[|@\w|\[\w|\/\/|\/\*|\*|$)/;
const MARKED_FN = /`([^`]+)`\s*\(|\b([A-Za-z_]\w*)\s*(?:<[^>]*>\s*)?\(/;
/** Tests written as a call or a function named for its test runner, by file type. */
function inlineTest(path: string, s: string): string | null {
  let m: RegExpExecArray | null;
  if (/\.(?:[cm]?[jt]sx?)$/.test(path)) return (m = /^\s*(?:it|test|Deno\.test)(?:\.(?:only|skip|todo|concurrent|failing))*\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1/.exec(s)) ? m[2]! : null;
  if (/\.py$/.test(path)) return (m = /^\s*(?:async\s+)?def\s+(test\w*)\s*\(/.exec(s)) ? m[1]! : null;
  if (/_test\.go$/.test(path)) return (m = /^func\s+((?:Test|Benchmark|Fuzz|Example)\w*)\s*\(/.exec(s)) ? m[1]! : null;
  if (/\.swift$/.test(path)) return (m = /^\s*func\s+(test\w+)\s*\(/.exec(s)) ? m[1]! : null;
  if (/\.rb$/.test(path)) return (m = /^\s*(?:it|test|specify)\s+(['"])(.+?)\1/.exec(s)) ? m[2]! : null;
  return null;
}

/** The tests a side of the diff adds or removes: a test whose mark or definition line is changed on that side. */
function testsOn(files: readonly DiffFile[], side: Side): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of files) {
    const path = fileOf(f, side);
    for (const h of f.hunks) {
      let mark: Line | null = null;
      for (const l of sideLines(h, side)) {
        const inline = inlineTest(path, l.s);
        if (inline !== null) { if (l.t !== " ") out.set(inline, path); mark = null; continue; }
        if (TEST_MARK.test(l.s)) { mark ??= l; continue; }
        if (mark && BETWEEN.test(l.s)) continue;
        if (mark) {
          const m = MARKED_FN.exec(l.s);
          const name = m ? m[1] ?? m[2]! : null;
          if (name && (l.t !== " " || mark.t !== " ")) out.set(name, path);
        }
        mark = null;
      }
    }
  }
  return out;
}

/** A public item by language: a line that declares it, with its kind and name. */
function publicItem(path: string, s: string): string | null {
  let m: RegExpExecArray | null;
  if (/\.rs$/.test(path)) return (m = /^\s*pub\s+(?:(?:async|unsafe|const|extern(?:\s+"[^"]*")?)\s+)*(fn|struct|enum|trait|type|const|static|mod|union)\s+([A-Za-z_]\w*)/.exec(s)) ? `pub ${m[1]} ${m[2]}` : null;
  if (/\.(?:[cm]?[jt]sx?)$/.test(path)) return (m = /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(function\*?|class|const|let|var|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/.exec(s)) ? `export ${m[1]} ${m[2]}` : null;
  if (/\.py$/.test(path)) return (m = /^(?:async\s+)?(def|class)\s+([A-Za-z]\w*)/.exec(s)) ? `${m[1]} ${m[2]}` : null;
  if (/\.go$/.test(path)) return (m = /^(?:func\s+(?:\([^)]*\)\s*)?|type\s+)([A-Z]\w*)/.exec(s)) ? `${s.startsWith("type") ? "type" : "func"} ${m[1]}` : null;
  if (/\.(?:java|kt|cs|swift)$/.test(path)) {
    m = /^\s*public\s+(?:(?:static|final|abstract|sealed|override|virtual|async|open|data|partial|readonly)\s+)*(class|interface|enum|record|struct|fun|func|[\w<>[\],.?]+)\s+([A-Za-z_]\w*)/.exec(s);
    return m ? `public ${m[1]} ${m[2]}` : null;
  }
  return null;
}

const itemName = (item: string): string => item.split(" ").pop()!;

/** The public items a side's changed lines declare, outside test files, by item with its file. */
function itemsOn(files: readonly DiffFile[], side: Side): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of files) {
    const path = fileOf(f, side);
    if (isTestPath(path)) continue;
    for (const h of f.hunks) for (const l of h) {
      if (l.t !== changed(side)) continue;
      const item = publicItem(path, l.s);
      if (item) out.set(item, path);
    }
  }
  return out;
}

const WORKFLOW = /(^|\/)(\.github\/workflows\/[^/]+|action)\.ya?ml$/;
const AGENT_FILE = /(^|\/)(AGENTS\.md|AGENT\.md|CLAUDE\.md|GEMINI\.md|\.cursorrules|\.windsurfrules|copilot-instructions\.md)$|(^|\/)\.cursor\/rules\/|(^|\/)\.github\/instructions\//;
/** Lines that hold no rule: blank, a rule line, a fence. */
const NO_RULE = /^\s*(?:[-*_=#`~>|]+\s*)?$/;

/** The added lines of files, trimmed. */
const addedIn = (files: readonly DiffFile[]): Set<string> => new Set(files.flatMap((f) => f.hunks.flatMap((h) => h.filter((l) => l.t === "+").map((l) => l.s.trim()))));

/** Removed lines of a file that `added` does not hold again (trimmed), in order. */
function droppedLines(f: DiffFile, added: ReadonlySet<string>, keep: (s: string) => boolean): { line: number; text: string }[] {
  return f.hunks.flatMap((h) => h.filter((l) => l.t === "-" && keep(l.s) && !added.has(l.s.trim())).map((l) => ({ line: l.n, text: l.s.trim() })));
}

export type Removals = {
  /** Tests by name the diff removes and does not add again anywhere, with their files. */
  testsRemoved: { name: string; file: string }[];
  /** How many test names the diff adds that it did not remove. */
  testsAdded: number;
  /** Public items (kind and name) removed and not declared again under the same name, with their files. */
  itemsRemoved: { item: string; file: string }[];
  /** Workflow steps (their `- name:`, `- uses:` or `- run:` line) removed and not added again, with their files. */
  stepsRemoved: { step: string; file: string }[];
  /** Lines removed from agent instruction files and not added again to any of them (a line moved between them is kept), by file. */
  agentLines: { file: string; lines: string[] }[];
};

/** What the diff removes, by the simple patterns above. */
export function removalsOf(files: readonly DiffFile[]): Removals {
  const oldTests = testsOn(files, "old"), newTests = testsOn(files, "new");
  const testsRemoved = [...oldTests].filter(([n]) => !newTests.has(n)).map(([name, file]) => ({ name, file }));
  const testsAdded = [...newTests.keys()].filter((n) => !oldTests.has(n)).length;
  const oldItems = itemsOn(files, "old"), newNames = new Set([...itemsOn(files, "new").keys()].map(itemName));
  const itemsRemoved = [...oldItems].filter(([i]) => !newNames.has(itemName(i))).map(([item, file]) => ({ item, file }));
  const stepsRemoved = files.filter((f) => WORKFLOW.test(f.oldPath))
    .flatMap((f) => droppedLines(f, addedIn([f]), (s) => /^\s*-\s+(?:name|uses|run):/.test(s)).map((l) => ({ step: l.text, file: f.oldPath })));
  const agentAdded = addedIn(files.filter((f) => AGENT_FILE.test(f.path)));
  const agentLines = files.filter((f) => AGENT_FILE.test(f.oldPath))
    .map((f) => ({ file: f.oldPath, lines: droppedLines(f, agentAdded, (s) => !NO_RULE.test(s)).map((l) => l.text) })).filter((x) => x.lines.length);
  return { testsRemoved, testsAdded, itemsRemoved, stepsRemoved, agentLines };
}

// ---- paths and commands in docs ----------------------------------------------------------------------------------------

/** A path or command a changed doc or the description names: where (a doc's path, or "the description") and the text as written. */
export type DocRef = { where: string; text: string };

const DOC = /\.(?:md|mdx|markdown|rst|adoc)$/i;
const SHELL_FENCE = /^\s*(?:```|~~~)\s*(sh|bash|shell|console|zsh|terminal)?\s*$/i;

/** The backticked spans of a line, and the line itself when it sits in a shell code block. */
function spansIn(s: string, fence: { open: boolean; shell: boolean }): string[] {
  const f = SHELL_FENCE.exec(s) ?? (/^\s*(?:```|~~~)/.test(s) ? [s, null] : null);
  if (f) {
    if (fence.open) { fence.open = false; fence.shell = false; } else { fence.open = true; fence.shell = !!f[1]; }
    return [];
  }
  if (fence.open) return fence.shell ? [s.trim().replace(/^\$\s+/, "")] : [];
  return [...s.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!.trim());
}

/** The paths and commands named in the added lines of changed docs and in the description. */
export function docRefsOf(files: readonly DiffFile[], body: string): DocRef[] {
  const out: DocRef[] = [];
  for (const f of files) {
    if (f.deleted || !DOC.test(f.path)) continue;
    for (const h of f.hunks) {
      // A hunk that starts inside a code block reads its lines as prose: no fence state from outside the hunk is known.
      const fence = { open: false, shell: false };
      for (const l of sideLines(h, "new")) {
        const spans = spansIn(l.s, fence);
        if (l.t === "+") for (const text of spans) out.push({ where: f.path, text });
      }
    }
  }
  const fence = { open: false, shell: false };
  for (const l of body.replace(/\r\n?/g, "\n").split("\n")) for (const text of spansIn(l, fence)) out.push({ where: "the description", text });
  const seen = new Set<string>();
  return out.filter((r) => { const k = `${r.where}\u0000${r.text}`; return seen.has(k) ? false : (seen.add(k), true); });
}

/** A path as a doc names it, or null for text that is no repository path (a URL, a placeholder, code). */
export const FILE_EXT = /\.(?:rs|toml|lock|md|mdx|rst|txt|ts|tsx|js|mjs|cjs|mts|json|jsonc|ya?ml|py|go|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|sh|bash|ps1|html|css|scss|sql|proto|xml|gradle|cfg|ini|conf|svg|png|wasm|nix|dockerfile)$/i;
export function pathOf(text: string): string | null {
  const t = text.replace(/:\d+(?:[-:]\d+)?$/, "").replace(/^\.\//, "");
  if (!t || /[\s<>{}*?$[\]()=,;'"|&@\\]|:\/\/|::|\.\.\.|^[-~/]|^\.\.\//.test(t)) return null;
  if (!t.includes("/") && !FILE_EXT.test(t)) return null;
  return t.replace(/\/$/, "");
}

/** A command as a doc names it: the runner and what it must find (a script, recipe, target, package or file). */
export type DocCommand = { runner: "script" | "just" | "make" | "cargo-package" | "file"; name: string; text: string };

const INTERPRETERS = new Set(["node", "python", "python3", "bash", "sh", "zsh", "deno", "tsx", "ts-node", "bun", "pwsh"]);

/**
 * The commands a span names, one per `&&` or `;` part: those whose script, recipe, target, package or file can be checked. A
 * package script counts only where the runner needs one: `npm`/`pnpm run <name>` and `npm`/`pnpm test`. `pnpm <name>`, yarn and bun
 * run a package binary or file of that name too, so a name that is no script there is unknown, not missing.
 */
export function commandsOf(text: string): DocCommand[] {
  const out: DocCommand[] = [];
  for (const part of text.split(/&&|;|\|\|/)) {
    const w = part.trim().split(/\s+/).filter((x) => !/^[A-Z_][A-Z0-9_]*=/.test(x));
    const [cmd, a1, a2] = w;
    if (!cmd || /[<>{}$*]/.test(part)) continue;
    if ((cmd === "npm" || cmd === "pnpm") && a1) {
      const name = a1 === "run" || (cmd === "npm" && a1 === "run-script") ? a2 : a1 === "test" ? a1 : undefined;
      if (name && !name.startsWith("-")) out.push({ runner: "script", name, text });
    } else if ((cmd === "just" || cmd === "make") && a1 && !a1.startsWith("-") && !a1.includes("=")) out.push({ runner: cmd, name: a1, text });
    else if (cmd === "cargo") {
      const i = w.findIndex((x) => x === "-p" || x === "--package");
      const pkg = i >= 0 ? w[i + 1] : w.find((x) => x.startsWith("--package="))?.slice(10);
      if (pkg && /^[\w-]+$/.test(pkg)) out.push({ runner: "cargo-package", name: pkg, text });
    } else if (INTERPRETERS.has(cmd) || (cmd === "uv" && a1 === "run")) {
      const file = w.slice(cmd === "uv" || cmd === "deno" ? 2 : 1).find((x) => !x.startsWith("-"));
      const p = file ? pathOf(file) : null;
      if (p && FILE_EXT.test(p)) out.push({ runner: "file", name: p, text });
    } else if (/^\.?\/?[\w.-]+\/[\w./-]+$/.test(cmd) || cmd.startsWith("./")) {
      const p = pathOf(cmd);
      if (p) out.push({ runner: "file", name: p, text });
    }
  }
  return out;
}

// ---- the description ---------------------------------------------------------------------------------------------------

/** The description's sentences that say tests, checks or CI pass, at most three, each cut to 200 characters. */
export function passClaims(body: string): string[] {
  const text = body.replace(/```[\s\S]*?```/g, " ").replace(/\r\n?/g, "\n");
  const out: string[] = [];
  for (const s of text.split(/(?<=[.!?])\s+|\n+/)) {
    const t = s.replace(/^[\s>*-]+|\s+$/g, "");
    if (t.startsWith("|")) continue;
    if (/\b(?:tests?|suite|ci|checks?|clippy|lint|build|tsc|cargo|pnpm|npm)\b[^.\n]{0,60}\b(?:pass(?:es|ed|ing)?|green|succeed(?:s|ed)?|clean|ok)\b|\[x\][^\n]*\b(?:tests?|clippy|lint|build|checks?|fmt)\b/i.test(s) && t) out.push(t.slice(0, 200));
    if (out.length >= 3) break;
  }
  return out;
}

/** The one place a diff line's text may need cutting for the facts file. */
export const clip = (s: string, max = 160): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
