// Applies a task's patch to the unpacked source on the host. The patch comes
// from a model or a PR, so it is checked before git sees it: no paths outside
// the tree, no symlinks. A binary file is applied, and then checked: its bytes
// must hash to the postimage named in the patch's index line (binaryProblem).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { inflateSync } from "node:zlib";

// The most bytes a patch may hold, and the most a binary entry may materialize: the cap is shared by both, so a binary
// result is no larger than the patch that carries it (binarySizeProblem sums the entries against it too). The same cap
// bounds each block of an entry, forward and reverse, the reverse blocks together, and the data of all blocks together
// (see binarySizeProblem): a change whose forward and reverse data together exceed it is refused before git runs.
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

/**
 * Reason the patch text must be refused, or null. A binary entry is refused unless `allowBinary` is set: only applyPatch, the
 * worker's bounded apply path, sets it. Any other caller (the workspace open, which runs its own `git apply`) keeps the refusal.
 */
export function patchProblem(patch: string, allowBinary = false): string | null {
  for (const line of patch.split("\n")) {
    const mode = /^(?:new file mode|deleted file mode|old mode|new mode) (\S+)\s*$/.exec(line) ?? /^index [0-9a-f.]+\.\.[0-9a-f.]+ (\S+)\s*$/.exec(line);
    if (mode && !/^100(644|755)$/.test(mode[1]!)) return "patch touches a symlink or special file";
    if (!allowBinary && /^(GIT binary patch|Binary files .* differ)$/.test(line)) return "patch has binary content";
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
const NO_INDEX = "patch refused: a binary entry has no index line with full object IDs";
const NO_SIZE = "patch refused: a binary entry has no readable declared size";
const BAD_BODY = "patch refused: a binary entry's body does not hold its declared size";
const TOO_LARGE = `patch refused: a binary entry would materialize more than ${PATCH_MAX_BYTES} bytes`;
const TOTAL = `patch refused: binary entries would materialize more than ${PATCH_MAX_BYTES} bytes together`;
const REVERSE_TOO_LARGE = `patch refused: a binary entry's reverse block would hold more than ${PATCH_MAX_BYTES} bytes`;
const REVERSE_TOTAL = `patch refused: binary entries' reverse blocks would hold more than ${PATCH_MAX_BYTES} bytes together`;
const AGGREGATE = `patch refused: binary entries' blocks would decode to more than ${PATCH_MAX_BYTES} bytes together`;

/** The path a `diff --git a/P b/P` header names when both sides are the same P; null for a rename, a quoted path or no path. */
function headerPath(rest: string): string | null {
  if (!rest.startsWith("a/")) return null;
  const n = (rest.length - 5) / 2;
  if (!Number.isInteger(n) || n < 1) return null;
  const p = rest.slice(2, 2 + n);
  return rest === `a/${p} b/${p}` ? p : null;
}

/**
 * The postimage hash of each binary entry in `patch`, keyed by the path the entry leaves in the tree (the source path for a
 * deletion). Both IDs of the index line must be full SHA-1 object names, 40 hex digits: an abbreviated one is not read, so the
 * patch never names a file by a prefix git could match in more than one way. SHA-1 is the only format read here because
 * `git apply` run outside a repository uses SHA-1 object names; a 64-digit (SHA-256) ID does not apply, so it is not read
 * either. A deletion's postimage is the full-length zeros. Null when a binary entry has no such index line, or two entries
 * name one path.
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
      index ??= /^index ([0-9a-f]{40})\.\.([0-9a-f]{40})(?: [0-7]+)?$/.exec(line);
      renamed ??= /^(?:rename|copy) to (.+)$/.exec(line)?.[1]?.replace(/\t.*$/, "");
      src ??= /^--- (.+)$/.exec(line)?.[1]?.replace(/\t.*$/, "");
      dst ??= /^\+\+\+ (.+)$/.exec(line)?.[1]?.replace(/\t.*$/, "");
    }
    if (!index) return null;
    const post = index[2]!;
    // `a/`/`b/` prefixes; "/dev/null" carries no prefix and yields undefined.
    const side = (v: string | undefined, prefix: string): string | undefined => (v?.startsWith(prefix) ? v.slice(prefix.length) : undefined);
    const path = /^0+$/.test(post) ? (side(src, "a/") ?? from) : (renamed ?? side(dst, "b/") ?? from);
    if (!path || out.has(path)) return null;
    out.set(path, post);
  }
  return out;
}

const BASE85 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~";

/**
 * The bytes of one base85 block, as git writes it: each line starts with a letter that gives its byte count (`A`-`Z` for
 * 1 to 26, `a`-`z` for 27 to 52), then groups of five digits, each group four bytes. Null when a line is malformed.
 */
function base85(lines: string[]): Buffer | null {
  const out: number[] = [];
  for (const line of lines) {
    const c = line.charCodeAt(0);
    const n = c >= 0x41 && c <= 0x5a ? c - 0x40 : c >= 0x61 && c <= 0x7a ? c - 0x46 : 0;
    const digits = line.slice(1);
    if (n === 0 || digits.length !== Math.ceil(n / 4) * 5) return null;
    const bytes: number[] = [];
    for (let i = 0; i < digits.length; i += 5) {
      let v = 0;
      for (const ch of digits.slice(i, i + 5)) {
        const d = BASE85.indexOf(ch);
        if (d < 0) return null;
        v = v * 85 + d;
      }
      if (v > 0xffffffff) return null;
      bytes.push(v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
    }
    out.push(...bytes.slice(0, n));
  }
  return Buffer.from(out);
}

/**
 * The result size a git delta names in its header: the source size, then the result size, each a little-endian base-128
 * number (seven bits a byte, the high bit set on every byte but the last). Null when either size is cut short or overlong (more
 * than seven bytes): the result size is not read past a source size that did not end, so the cursor cannot land on bytes that
 * belong to it.
 */
function deltaResult(delta: Buffer): number | null {
  let p = 0;
  const varint = (): number | null => {
    let v = 0;
    for (let shift = 0; p < delta.length && shift < 49; shift += 7) {
      const c = delta[p++]!;
      v += (c & 0x7f) * 2 ** shift;
      if (!(c & 0x80)) return v;
    }
    return null;
  };
  if (varint() === null) return null; // the source size: the tree file's own, which git checks
  return varint();
}

/**
 * One block of a binary section, whose `literal <n>` or `delta <n>` header is `lines[at]`: where the next block starts (past
 * the blank line that ends this one), and the bytes the block materializes (`result`).
 *
 * git deflates both kinds: the body is base85 text of a zlib stream, and it inflates to exactly n bytes. A literal's n bytes
 * are its result, so its result is n. A delta's n bytes are its instructions, and the result size is read from their header.
 * Each block counts against `budget`, the running total over every block of every entry, forward and reverse, the larger of
 * its n and the length its body decodes to (read from the base85 line headers, before decoding): a body can decode to a zlib
 * stream far larger than the n it inflates to, and git holds both. A block that would take the total over PATCH_MAX_BYTES is
 * refused before its body is decoded or inflated, so the preflight never allocates past the budget. The inflate itself is
 * capped at n, so a body that inflates to more is refused too.
 * A declared n over the per-block cap is refused before the budget is charged, since a small body can inflate to a large one.
 * A refusal is returned as its message; `tooLarge` is the message for a declared size over the cap, naming the block's direction.
 */
function readBlock(lines: string[], at: number, tooLarge: string, budget: { used: number }): { next: number; result: number } | string {
  const header = /^(literal|delta) (\d+)$/.exec(lines[at] ?? "");
  if (!header) return NO_SIZE;
  const size = Number(header[2]);
  if (size > PATCH_MAX_BYTES) return tooLarge;
  let end = at + 1;
  while (end < lines.length && lines[end] !== "") end++;
  // The decoded length, from each line's leading letter (base85 gives the same counts); a line with no count is malformed.
  let decoded = 0;
  for (const line of lines.slice(at + 1, end)) {
    const c = line.charCodeAt(0);
    const n = c >= 0x41 && c <= 0x5a ? c - 0x40 : c >= 0x61 && c <= 0x7a ? c - 0x46 : 0;
    if (n === 0) return BAD_BODY;
    decoded += n;
  }
  const charge = Math.max(size, decoded);
  if (budget.used + charge > PATCH_MAX_BYTES) return AGGREGATE;
  budget.used += charge;
  const stored = base85(lines.slice(at + 1, end));
  if (!stored) return BAD_BODY;
  let inflated: Buffer;
  try {
    inflated = inflateSync(stored, { maxOutputLength: Math.max(size, 1) });
  } catch {
    return BAD_BODY;
  }
  if (inflated.length !== size) return BAD_BODY;
  if (header[1] === "literal") return { next: end + 1, result: size };
  const named = deltaResult(inflated);
  if (named === null) return BAD_BODY;
  return { next: end + 1, result: named };
}

/**
 * Why the binary entries of `patch` would materialize more than PATCH_MAX_BYTES, or why their blocks would hold more than
 * it, or null. A binary section holds two blocks, the forward one and then the reverse one, and `git apply --numstat`
 * inflates the reverse one as well as applying the forward one, so both are bounded before git runs. Every block's
 * declared size is capped by PATCH_MAX_BYTES, and so is its result (a delta's named result size, which is read from its
 * header); a missing or malformed size is refused by readBlock, and so is a body that is malformed base85 or does not inflate
 * to exactly its declared size.
 *
 * All blocks, forward and reverse, of all entries are summed against the cap before each block's body is decoded (readBlock),
 * each charged the larger of its declared size and the length its body decodes to. That bounds the data git materializes for
 * the patch, so a patch whose blocks together hold more than the cap is refused, deterministically, before git runs, even when
 * each block is under its own cap.
 *
 * The forward results of all entries are summed against the cap: that is what the patch materializes. The reverse results
 * are summed against the same cap too, and that bound is needed: a deletion materializes nothing forward, so the forward
 * sum does not bound what git holds for it, and git keeps every entry's blocks in memory until it finishes. A reverse block is
 * the preimage, the bytes a change replaces, so for a change to a file this sum is about the same as the forward sum, and a
 * legitimate change over the cap is refused here, deterministically. A section with no `GIT binary patch` body (a
 * `Binary files` line, as a deletion may carry) holds no blocks and is not read.
 */
export function binarySizeProblem(patch: string): string | null {
  let total = 0;
  let reverseTotal = 0;
  const budget = { used: 0 };
  for (const section of patch.split(/^(?=diff --git )/m)) {
    const lines = section.split("\n");
    const at = lines.indexOf("GIT binary patch");
    if (at < 0) continue;
    const forward = readBlock(lines, at + 1, TOO_LARGE, budget);
    if (typeof forward === "string") return forward;
    if (forward.result > PATCH_MAX_BYTES) return TOO_LARGE;
    total += forward.result;
    if (total > PATCH_MAX_BYTES) return TOTAL;
    const reverse = readBlock(lines, forward.next, REVERSE_TOO_LARGE, budget);
    if (typeof reverse === "string") return reverse;
    if (reverse.result > PATCH_MAX_BYTES) return REVERSE_TOO_LARGE;
    reverseTotal += reverse.result;
    if (reverseTotal > PATCH_MAX_BYTES) return REVERSE_TOTAL;
  }
  return null;
}

/**
 * Why the file at `file` is not the binary content that the postimage `post` names, or null when it is. A zero postimage is
 * a deletion, so the file must be absent; a path whose parent is now a file is absent too (ENOTDIR). lstat does not follow a
 * symlink, so a link is refused rather than read. A file larger than PATCH_MAX_BYTES cannot be the result of a checked patch
 * (binarySizeProblem), so it is refused by its size before it is hashed. The bytes are hashed the way git hashes a blob
 * (`blob <len>\0`, then the bytes, SHA-1), with node:crypto: `git hash-object` would run the tree's clean filters and
 * line-ending conversion on the bytes, and the index line records the raw bytes git wrote. `post` is a full SHA-1 name
 * (postimages reads no other), the only object format `git apply` outside a repository applies.
 */
export function binaryProblem(file: string, post: string): string | null {
  let st: Stats | null = null;
  try {
    st = lstatSync(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return MISMATCH;
  }
  if (/^0+$/.test(post)) return st ? MISMATCH : null;
  if (!st?.isFile() || st.size > PATCH_MAX_BYTES) return MISMATCH;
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
  const problem = patchProblem(patch, true);
  if (problem) return `patch refused: ${problem}`;
  if (repositoryShaped(srcDir)) return "patch refused: the source tree is shaped like a git repository";
  const indexed = postimages(patch);
  if (!indexed) return NO_INDEX;
  const sized = binarySizeProblem(patch);
  if (sized) return sized;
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
