// The PR's own change as the lines it adds and removes, without the context lines and line numbers that a merge of the base branch moves.
import { createHash } from "node:crypto";
import { headerPaths } from "./diff.ts";

/** Per file: the header lines that say more than the text (mode, rename, binary) and each hunk's added and removed lines. */
type Parsed = Map<string, string[]>;

const META = /^(new file mode|deleted file mode|old mode|new mode|rename from|rename to|Binary files|GIT binary patch)/;

/**
 * The new name of a `diff --git` line, quoted names (non-ASCII paths) read as git writes them; null for any other line. A header whose
 * names cannot be read gives the text after `diff --git`, so the file is compared under some name and never skipped.
 */
const pathOf = (line: string): string | null => (line.startsWith("diff --git ") ? headerPaths(line)?.[1] ?? line.slice("diff --git ".length) : null);

function parse(diff: string): Parsed {
  const out: Parsed = new Map();
  let hunks: string[] | null = null, cur: string[] | null = null;
  const flush = () => { if (cur?.length && hunks) hunks.push(cur.join("\n")); cur = null; };
  for (const line of diff.split("\n")) {
    const path = pathOf(line);
    if (path !== null) { flush(); hunks = []; out.set(path, hunks); continue; }
    if (!hunks) continue;
    if (line.startsWith("@@")) { flush(); cur = []; continue; }
    if (!cur) { if (META.test(line)) hunks.push(`# ${line}`); continue; }
    if ((line.startsWith("+") || line.startsWith("-")) && !line.startsWith("\\")) cur.push(line);
  }
  flush();
  return out;
}

/** A file's header lines, sorted, and its added and removed lines in order, whatever hunks the diff split them into. */
const fileOf = (hunks: string[]): { meta: string; lines: string[] } => ({
  meta: hunks.filter((x) => x.startsWith("# ")).sort().join("\n"),
  lines: hunks.filter((x) => !x.startsWith("# ")).flatMap((x) => x.split("\n")),
});

/**
 * A hash of what the diff adds and removes, equal for two diffs whose changes are the same lines in the same order whatever the surrounding
 * context: a merge of the base that changes lines near the PR's moves line numbers and splits or joins hunks.
 */
function ownDiffKey(diff: string): string {
  const h = createHash("sha256");
  for (const [path, hunks] of [...parse(diff)].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const f = fileOf(hunks);
    h.update(`${path}\0${f.meta}\0${f.lines.join("\n")}\0\0`);
  }
  return h.digest("hex");
}

/** True when the diff touches a binary file, whose content the added and removed lines do not show. */
const hasBinary = (diff: string): boolean => /^(Binary files |GIT binary patch)/m.test(diff);

/**
 * The binary files whose content differs between two own diffs of one PR, which the added and removed lines do not show (changedHunks):
 * their section's `index` line names another blob, or only one of the two has the file.
 */
export function changedBinaries(before: string, after: string): string[] {
  const blobs = (diff: string): Map<string, string> => new Map(diff.split(/^(?=diff --git )/m).flatMap((section) => {
    const path = pathOf(section.split("\n", 1)[0]!);
    return path !== null && hasBinary(section) ? [[path, /^index [0-9a-f]+\.\.([0-9a-f]+)/m.exec(section)?.[1] ?? ""] as const] : [];
  }));
  const was = blobs(before), now = blobs(after);
  // Two reads may cut a blob's id at another length.
  const same = (a: string | undefined, b: string | undefined): boolean => !!a && !!b && (a.startsWith(b) || b.startsWith(a));
  return [...new Set([...was.keys(), ...now.keys()])].filter((path) => !same(was.get(path), now.get(path)));
}

/** Two diffs of one PR make the same change: the same added and removed lines, and no binary file whose content they cannot show. */
export const sameOwnDiff = (before: string, after: string): boolean => !hasBinary(before) && !hasBinary(after) && ownDiffKey(before) === ownDiffKey(after);

/**
 * The paths whose header lines or added and removed lines, in order, differ between two own diffs of one PR: a hunk that the file's earlier
 * hunks repeat, hunks swapped within a file, and a file only one diff has (a section with only header lines included) are changes too. A
 * merge of the base branch that leaves the lines as they were changes none (ownDiffKey).
 */
export function changedPaths(before: string, after: string): string[] {
  const was = parse(before), now = parse(after);
  const key = (hunks: string[] | undefined): string | null => {
    if (!hunks) return null;
    const f = fileOf(hunks);
    return `${f.meta}\0${f.lines.join("\n")}`;
  };
  return [...new Set([...was.keys(), ...now.keys()])].filter((path) => key(was.get(path)) !== key(now.get(path)));
}

/**
 * What the PR's own diff changed from `before` to `after`: changedHunks, and the files it leaves out although their lines differ
 * (changedPaths) shown whole, so a change that repeats or moves the PR's own lines reaches the reader. Empty only when the two make the same change
 * (sameOwnDiff, but for a binary file's content: changedBinaries).
 */
export function changedOwn(before: string, after: string): string {
  const plain = changedHunks(before, after);
  const shown = new Set(plain.split("\n").flatMap((line) => pathOf(line) ?? []));
  const left = changedPaths(before, after).filter((path) => !shown.has(path));
  return left.length ? changedHunks(before, after, left) : plain;
}

/**
 * What the PR's diff changed from `before` to `after`, as diff text: the hunks of `after` that are not in `before` (with their file headers, which also
 * shows a mode or rename change), then a section of the PR's earlier hunks that `after` no longer has. A file in `touched` shows whole: all its
 * hunks in `after`, and for one `after` no longer has, its header lines marked gone. Empty when no hunk is new and none is lost (changedOwn
 * also names a repeated or moved one).
 */
export function changedHunks(before: string, after: string, touched: readonly string[] = []): string {
  const all = new Set(touched);
  const was = parse(before), now = parse(after);
  // One block per path, so a path's header appears once and its dropped hunks sit inside its own block.
  const blocks = new Map<string, string[]>();
  let file: string | null = null, header: string[] = [], hunk: string[] = [];
  const body = (h: string[]) => h.filter((l) => l.startsWith("+") || l.startsWith("-")).join("\n");
  const block = (path: string, head: string[]) => { let b = blocks.get(path); if (!b) blocks.set(path, (b = [...head])); return b; };
  const endHunk = () => {
    if (file && hunk.length && (all.has(file) || !(was.get(file) ?? []).includes(body(hunk)))) block(file, header).push(...hunk);
    hunk = [];
  };
  const endFile = () => {
    endHunk();
    if (!file) return;
    const metaOf = (m: string[]) => m.filter((h) => h.startsWith("# ")).sort().join("\n");
    if (all.has(file) || metaOf(was.get(file) ?? []) !== metaOf(now.get(file) ?? [])) block(file, header);
  };
  for (const line of after.split("\n")) {
    const path = pathOf(line);
    if (path !== null) { endFile(); file = path; header = [line]; continue; }
    if (!file) continue;
    if (line.startsWith("@@")) { endHunk(); hunk = [line]; continue; }
    if (hunk.length) hunk.push(line);
    else header.push(line);
  }
  endFile();
  // The PR's earlier hunks that `after` no longer has; every line is marked so none reads as an addition.
  for (const [path, hunks] of was) {
    const kept = new Set(now.get(path) ?? []);
    const lost = hunks.filter((h) => !h.startsWith("# ") && !kept.has(h));
    // A touched file whose section is gone from `after` is named, with its header lines, though it had no hunk to show.
    const gone = all.has(path) && !now.has(path)
      ? ["@@ PR change no longer in the diff @@", ...hunks.filter((h) => h.startsWith("# ")).map((h) => `(gone) ${h.slice(2)}`), ...(hunks.length ? [] : ["(gone) the file's section, with no added or removed line"])]
      : [];
    if (lost.length || gone.length) block(path, [`diff --git a/${path} b/${path}`]).push(...gone, ...lost.flatMap((h) => ["@@ PR change no longer in the diff @@", ...h.split("\n").map((l) => `(gone) ${l}`)]));
  }
  const out = [...blocks.values()].flat();
  return out.length ? `${out.join("\n")}\n` : "";
}
