// Applies a task's patch to the unpacked source on the host. The patch comes
// from a model or a PR, so it is checked before git sees it: no paths outside
// the tree, no symlinks. A binary file is applied, and then checked: its bytes
// must hash to the postimage named in the patch's index line (binaryProblem).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";

export const PATCH_MAX_BYTES = 1024 * 1024;

// git runs on the host with the unpacked source as its working directory, and that tree is a contributor's. git must
// never take the tree for a repository: a repository's `config` names commands (filters, fsmonitor) that git starts.
// `safe.bareRepository=explicit` (git 2.38 and later) makes git ignore a bare repository it finds by itself; the other
// options name the programs and attributes a repository's config could otherwise choose.
export const UNTRUSTED_TREE = ["-c", "safe.bareRepository=explicit", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.attributesFile=/dev/null"];

/**
 * True when git, started in `dir`, would take `dir` itself for a repository: it holds `.git`, or the three entries that
 * make a bare repository. An older git does not know `safe.bareRepository`, so the worker refuses such a tree
 * before git sees it. The ceiling in `git()` already stops the search above `dir`.
 */
export function repositoryShaped(dir: string): boolean {
  const has = (name: string): boolean => {
    try {
      lstatSync(join(dir, name));
      return true;
    } catch {
      return false;
    }
  };
  return has(".git") || (has("HEAD") && has("objects") && has("refs"));
}

// The ceiling keeps git from finding a repository above the source dir, where it would skip every path outside the working directory's prefix.
// `ran`: git ran to its end (it exited with a code, however it judged the patch); false when it could not start, was stopped for
// time or output, or was killed, which says nothing about the patch.
function git(args: string[], cwd: string): Promise<{ ok: boolean; ran: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) =>
    execFile("git", [...UNTRUSTED_TREE, ...args], { cwd, timeout: 60_000, maxBuffer: 8 * 1024 * 1024, env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", LC_ALL: "C", GIT_CEILING_DIRECTORIES: dirname(cwd) } }, (err, stdout, stderr) =>
      resolve({ ok: !err, ran: !err || (typeof err.code === "number" && !err.killed), stdout: String(stdout), stderr: String(stderr || (err ? err.message : "")) }),
    ),
  );
}

function badPath(p: string): boolean {
  return p.startsWith("/") || p.includes("\0") || p.includes("\\") || /^[A-Za-z]:/.test(p) || p.split("/").some((s) => s === ".." || s === ".git");
}

/** Reason the patch text must be refused, or null. */
export function patchProblem(patch: string): string | null {
  for (const line of patch.split("\n")) {
    const mode = /^(?:new file mode|deleted file mode|old mode|new mode) (\S+)\s*$/.exec(line) ?? /^index [0-9a-f.]+\.\.[0-9a-f.]+ (\S+)\s*$/.exec(line);
    if (mode && !/^100(644|755)$/.test(mode[1]!)) return "patch touches a symlink or special file";
    if (/^(rename|copy) (from|to) /.test(line) || /^(---|\+\+\+) /.test(line) || /^diff --git /.test(line)) {
      const rest = line.replace(/^(diff --git|---|\+\+\+|(rename|copy) (from|to)) /, "");
      for (const tok of line.startsWith("diff --git ") ? rest.split(/ (?=[ab]\/)/) : [rest]) {
        const p = tok.replace(/\t.*$/, "").replace(/^"|"$/g, "").replace(/^[ab]\//, "");
        if (tok.startsWith("\"") && /\\/.test(tok)) return "patch has an escaped path";
        if (p !== "/dev/null" && badPath(p)) return "patch path outside the tree";
      }
    }
  }
  return null;
}

/** First line of git's error, with directories and control characters removed. */
export function scrubGitError(text: string, dirs: string[]): string {
  let line = text.split("\n").find((l) => l.trim()) ?? "";
  for (const d of dirs) line = line.replaceAll(d, "<dir>");
  return line.replace(/[^\x20-\x7e]/g, "?").slice(0, 160);
}

const MISMATCH = "patch refused: binary content does not match the patch index";
const NO_INDEX = "patch refused: a binary entry has no readable index line";

/** The path a `diff --git a/P b/P` header names when both sides are the same P; null for a rename, a quoted path or no path. */
function headerPath(rest: string): string | null {
  if (!rest.startsWith("a/")) return null;
  const n = (rest.length - 5) / 2;
  if (!Number.isInteger(n) || n < 1) return null;
  const p = rest.slice(2, 2 + n);
  return rest === `a/${p} b/${p}` ? p : null;
}

/**
 * The postimage hash (as the index line writes it, full or abbreviated to 7 or more hex digits) of each binary entry in
 * `patch`, keyed by the path the entry leaves in the tree (the source path for a deletion). Null when a binary entry has no
 * index line this reads, or two entries name one path.
 *
 * Only the header of a binary section is read: up to its first `@@`, `GIT binary patch` or `Binary files` line, so the
 * base85 body is never taken for a header. The path is the `rename to`/`copy to` line, else `+++ b/P`, else the `diff --git` header;
 * a deletion is keyed by `--- a/P`, else the same header. git writes no `---` or `+++` line for a binary entry, so the
 * `diff --git` header is the usual source; it names a path unambiguously only when both sides are equal, so a rename
 * without a `rename to` line gives no path and is refused. A path git quotes is refused earlier, by patchProblem.
 */
export function postimages(patch: string): Map<string, string> | null {
  const out = new Map<string, string>();
  for (const section of patch.split(/^(?=diff --git )/m)) {
    if (!section.startsWith("diff --git ") || !/^(GIT binary patch|Binary files )/m.test(section)) continue;
    const from = headerPath(section.split("\n", 1)[0]!.slice("diff --git ".length));
    let index: RegExpExecArray | null = null;
    let renamed: string | undefined;
    let src: string | undefined;
    let dst: string | undefined;
    for (const line of section.split("\n")) {
      if (/^(@@|GIT binary patch|Binary files )/.test(line)) break;
      index ??= /^index [0-9a-f]+\.\.([0-9a-f]{7,})(?: [0-7]+)?$/.exec(line);
      renamed ??= /^(?:rename|copy) to (.+)$/.exec(line)?.[1]?.replace(/\t.*$/, "");
      src ??= /^--- (.+)$/.exec(line)?.[1]?.replace(/\t.*$/, "");
      dst ??= /^\+\+\+ (.+)$/.exec(line)?.[1]?.replace(/\t.*$/, "");
    }
    if (!index) return null;
    const post = index[1]!;
    // `a/`/`b/` prefixes; "/dev/null" carries no prefix and yields undefined.
    const side = (v: string | undefined, prefix: string): string | undefined => (v?.startsWith(prefix) ? v.slice(prefix.length) : undefined);
    const path = /^0+$/.test(post) ? (side(src, "a/") ?? from) : (renamed ?? side(dst, "b/") ?? from);
    if (!path || out.has(path)) return null;
    out.set(path, post);
  }
  return out;
}

/**
 * Why the file at `file` is not the binary content that the postimage `post` names, or null when it is. A zero postimage is
 * a deletion, so the file must be absent. lstat does not follow a symlink, so a link is refused rather than read. The bytes
 * are hashed the way git hashes a blob (`blob <len>\0`, then the bytes, SHA-1), with node:crypto: `git hash-object` would run
 * the tree's clean filters and line-ending conversion on the bytes, and the index line records the raw bytes git wrote.
 */
export function binaryProblem(file: string, post: string): string | null {
  let st: Stats | null = null;
  try {
    st = lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return MISMATCH;
  }
  if (/^0+$/.test(post)) return st ? MISMATCH : null;
  if (!st?.isFile()) return MISMATCH;
  // Streamed in chunks: a delta against a large file in the tree can leave a result far larger than the patch.
  const hash = createHash("sha1").update(`blob ${st.size}\0`);
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) hash.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex").startsWith(post) ? null : MISMATCH;
}

/**
 * The summary for a git that failed: `patch does not apply: <git's first error line>` when git ran to its end and judged the
 * patch, so the same patch on the same base fails the same way again; else `patch could not be tried: <reason>` (git did not
 * start, or was stopped for time or output), which the gate retries as an infrastructure failure, not as a refused patch.
 */
function gitFailure(r: { ran: boolean; stderr: string }, dirs: string[]): string {
  return r.ran ? `patch does not apply: ${scrubGitError(r.stderr, dirs)}` : `patch could not be tried: git did not run to its end: ${scrubGitError(r.stderr, dirs)}`;
}

/** Applies `patch` in `srcDir`. `scratch` is a directory outside the tree for the patch file. Returns an error summary or null. */
export async function applyPatch(patch: string, srcDir: string, scratch: string): Promise<string | null> {
  const problem = patchProblem(patch);
  if (problem) return `patch refused: ${problem}`;
  if (repositoryShaped(srcDir)) return "patch refused: the source tree is shaped like a git repository";
  const indexed = postimages(patch);
  if (!indexed) return NO_INDEX;
  const file = `${scratch}/change.patch`;
  writeFileSync(file, patch);
  const dirs = [srcDir, scratch];
  const names = await git(["apply", "--numstat", "-z", file], srcDir);
  if (!names.ok) return gitFailure(names, dirs);
  if (!names.stdout) return "patch does not apply: patch changes no files";
  const parts = names.stdout.split("\0");
  const binary: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const m = /^(\S+)\t(\S+)\t([\s\S]*)$/.exec(parts[i]);
    if (!m) continue;
    const paths = m[3] === "" ? [parts[++i] ?? "", parts[++i] ?? ""] : [m[3]];
    if (paths.some(badPath)) return "patch refused: patch path outside the tree";
    // A binary entry shows `-` counts. Its path is the last one: the new name of a rename, else the only one.
    if (m[1] === "-" || m[2] === "-") {
      const dest = paths[paths.length - 1]!;
      if (!indexed.has(dest)) return NO_INDEX;
      binary.push(dest);
    }
  }
  const check = await git(["apply", "--check", file], srcDir);
  if (!check.ok) return gitFailure(check, dirs);
  const done = await git(["apply", file], srcDir);
  if (!done.ok) return gitFailure(done, dirs);
  // The check runs after git has written the files, so a mismatch leaves the applied bytes in the tree. That is safe because
  // the caller fails the task and discards the tree without running a step on it.
  for (const dest of binary) {
    const problem = binaryProblem(join(srcDir, dest), indexed.get(dest)!);
    if (problem) return problem;
  }
  return null;
}
