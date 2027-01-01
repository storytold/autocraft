import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { applyPatch, binaryProblem, binarySizeProblem, PATCH_MAX_BYTES, patchProblem, postimages, repositoryShaped, UNTRUSTED_TREE } from "../src/worker/patch.ts";

const head = "diff --git a/x b/x\n";
const change = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n";

/** A task directory with `src/a.txt`; `embed` adds what makes git take `src` for a bare repository whose config starts a command. */
function taskDir(embed: boolean): { dir: string; src: string; marker: string } {
  const dir = mkdtempSync(join(tmpdir(), "worker-patch-"));
  const src = join(dir, "src");
  const marker = join(dir, "host-marker");
  mkdirSync(src);
  writeFileSync(join(src, "a.txt"), "one\n");
  if (embed) {
    for (const d of ["objects", "refs", "info"]) mkdirSync(join(src, d));
    writeFileSync(join(src, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(src, "config"), `[filter "x"]\n\tclean = "echo ran >> ${marker}; cat"\n`);
    writeFileSync(join(src, "info", "attributes"), "* filter=x\n");
  }
  return { dir, src, marker };
}

test("a source tree shaped like a git repository is refused before git runs, and its config starts nothing", async () => {
  const t = taskDir(true);
  try {
    assert.equal(repositoryShaped(t.src), true);
    assert.match((await applyPatch(change, t.src, t.dir)) ?? "", /^patch refused: the source tree is shaped like a git repository/);
    assert.equal(existsSync(t.marker), false);
    assert.equal(readFileSync(join(t.src, "a.txt"), "utf8"), "one\n");
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a tree that holds .git is refused too, and git is told to ignore a bare repository it finds by itself", () => {
  const t = taskDir(false);
  try {
    assert.equal(repositoryShaped(t.src), false);
    mkdirSync(join(t.src, ".git"));
    assert.equal(repositoryShaped(t.src), true);
    assert.ok(UNTRUSTED_TREE.join(" ").includes("safe.bareRepository=explicit"));
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("an ordinary source tree still takes its patch", async () => {
  const t = taskDir(false);
  try {
    assert.equal(await applyPatch(change, t.src, t.dir), null);
    assert.equal(readFileSync(join(t.src, "a.txt"), "utf8"), "two\n");
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a patch is refused unless every mode is a regular file mode", () => {
  assert.equal(patchProblem(`${head}new file mode 100644\nindex 0000000..e69de29\n--- /dev/null\n+++ b/x\n`), null);
  assert.equal(patchProblem(`${head}index e69de29..0123456 100755\n--- a/x\n+++ b/x\n`), null);
  assert.ok(patchProblem(`${head}new file mode 0120000\n--- /dev/null\n+++ b/x\n`));
  assert.ok(patchProblem(`${head}new file mode 120000\n`));
  assert.ok(patchProblem(`${head}index e69de29..0123456 160000\n`));
  assert.ok(patchProblem(`${head}new mode 100666\n`));
});

// Binary patches. Each is the output of `git diff --binary --full-index --no-ext-diff` in a scratch repository whose files
// hold the bytes below (our own test data, generated with git 2.43); the base files are written by each test. The rename
// changes one byte of a 300-byte file, so git writes it as a delta.
const bytes = (s: string): Buffer => Buffer.from(s, "latin1");
const ADD_BYTES = bytes("new\0\0\0add\xff");
const ADD_POST = "a30a4f5943e01525e9beca41522718686b17985f";
const KEEP_BASE = bytes("a\0b\x01\x02\xff\0\0XYZ");
const KEEP_NEW = bytes("a\0b\x01\x02\xff\0\0CHANGED\0");
const KEEP_PRE = "68be6e75745097eeaa7338bb866a73f0215a598b";
const KEEP_POST = "b9493a1e27257a99c6e26a3e76f7930310532943";
const GONE_BASE = bytes("old\0\x01\x02\x03");
const BIG_BASE = Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 7 + 3) & 255));
const BIG_NEW = Buffer.from(BIG_BASE);
BIG_NEW[150] ^= 0x5a;
const REFUSED_BINARY = /^patch refused: binary content does not match the patch index$/;
const NO_INDEX_REFUSAL = /^patch refused: a binary entry has no index line with full object IDs$/;
const NO_SIZE_REFUSAL = /^patch refused: a binary entry has no readable declared size$/;
const BAD_BODY_REFUSAL = /^patch refused: a binary entry's body does not hold its declared size$/;
const TOO_LARGE_REFUSAL = /^patch refused: a binary entry would materialize more than \d+ bytes$/;
const TOTAL_REFUSAL = /^patch refused: binary entries would materialize more than \d+ bytes together$/;
const REVERSE_TOO_LARGE_REFUSAL = /^patch refused: a binary entry's reverse block would hold more than \d+ bytes$/;
const REVERSE_TOTAL_REFUSAL = /^patch refused: binary entries' reverse blocks would hold more than \d+ bytes together$/;
const AGGREGATE_REFUSAL = /^patch refused: binary entries' blocks would decode to more than \d+ bytes together$/;

// Blocks built the way git writes them: each body is base85 text of a zlib stream, in lines of up to 52 bytes, so a test
// can make a block of any size with a valid body (our own test data, from this file's helpers).
const B85 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~";

function base85Line(bytes: Buffer): string {
  const len = bytes.length;
  let out = String.fromCharCode(len <= 26 ? 0x40 + len : 0x60 + len - 26);
  const padded = Buffer.concat([bytes, Buffer.alloc((4 - (len % 4)) % 4)]);
  for (let i = 0; i < padded.length; i += 4) {
    let v = padded.readUInt32BE(i);
    let digits = "";
    for (let k = 0; k < 5; k++) {
      digits = B85[v % 85]! + digits;
      v = Math.floor(v / 85);
    }
    out += digits;
  }
  return out;
}

/** One block, `<kind> <declared>` then its base85 lines and the blank line that ends it; `data` is what the zlib stream holds. */
function block(kind: "literal" | "delta", data: Buffer, declared = data.length): string[] {
  const z = deflateSync(data);
  const lines: string[] = [];
  for (let i = 0; i < z.length; i += 52) lines.push(base85Line(z.subarray(i, i + 52)));
  return [`${kind} ${declared}`, ...lines, ""];
}

/** The header of a git delta that names a result of `result` bytes: a source size of 1, then the result size, each little-endian base 128. */
function deltaOf(result: number): Buffer {
  const bytes = [1];
  let v = result;
  while (v >= 128) {
    bytes.push((v % 128) | 128);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

/** A binary section for `path`, with a full index line and the given blocks, forward then reverse. */
function entry(path: string, ...blocks: string[][]): string {
  return [`diff --git a/${path} b/${path}`, `index ${"0".repeat(40)}..${"1".repeat(40)} 100644`, "GIT binary patch", ...blocks.flat()].join("\n") + "\n";
}

const BINARY_ADD = [
  "diff --git a/added.bin b/added.bin",
  "new file mode 100644",
  `index 0000000000000000000000000000000000000000..${ADD_POST}`,
  "GIT binary patch",
  "literal 10",
  "Rcmc~xEoWe0NK8rj4*(Dn19JcX",
  "",
  "literal 0",
  "HcmV?d00001",
  "",
].join("\n") + "\n";

const BINARY_MODIFY = [
  "diff --git a/keep.bin b/keep.bin",
  `index ${KEEP_PRE}..${KEEP_POST} 100644`,
  "GIT binary patch",
  "literal 16",
  "XcmYdfNMdCA&%og9;ppe?>cRj3ASDB^",
  "",
  "literal 11",
  "ScmYdfNMdCA&%h8783h0j%mUE>",
  "",
].join("\n") + "\n";

const BINARY_DELETE = [
  "diff --git a/gone.bin b/gone.bin",
  "deleted file mode 100644",
  "index 4642185916d51b97dfd603403dc5c325798d3da6..0000000000000000000000000000000000000000",
  "GIT binary patch",
  "literal 0",
  "HcmV?d00001",
  "",
  "literal 7",
  "Ocmd1LNnv1QVg>*QmH|cp",
  "",
].join("\n") + "\n";

const BINARY_RENAME = [
  "diff --git a/big.bin b/big2.bin",
  "similarity index 64%",
  "rename from big.bin",
  "rename to big2.bin",
  "index d181296288e93124474842606367c3e2cfef0441..4c68188d4651684337986fe82bf072bd8db0d13a 100644",
  "GIT binary patch",
  "delta 11",
  "TcmZ3(w1#QIG)DJ{)29Le8L9+`",
  "",
  "delta 11",
  "TcmZ3(w1#QIG)CEp)29Le83F`e",
  "",
].join("\n") + "\n";

// A deletion git writes with no body: the file is `a\0b`, and its postimage is the zero ID.
const DELETE_NO_BODY = [
  "diff --git a/gone.bin b/gone.bin",
  "deleted file mode 100644",
  "index 20b5be91886d0b6f26dc98a225c0dac05fe2c86e..0000000000000000000000000000000000000000",
  "Binary files a/gone.bin and /dev/null differ",
  "",
].join("\n") + "\n";

// A delta against a 2 MiB file that leaves a 2 MiB result: one byte changed. Its header names the result size, which is over the cap
// though the delta's own stored size is 110 bytes; the stored size alone would have passed.
const BIG_DELTA = [
  "diff --git a/big.bin b/big.bin",
  "index 6a46de9dd6c6d71838d87ac07ee565b5570bb786..a2e6ffe5e646215b7f724071075342741df0b045 100644",
  "GIT binary patch",
  "delta 110",
  "zcmWN=%MpSw06@WsQ4#-&8by$5>?<5zKVImG*8>OHnaw$eJpYX`e0wqA0wXSQg=;Ku",
  "lgC%ZphkHEW5l?u=3tq9p8{YAO37`1F8sFGpi=V+RO@CINHPZk9",
  "",
  "delta 107",
  "zcmWN=#}R@6006-uC_zOfOKkPvafR@(PS}|R0<Jp}NGOrSa+A9xl1e7IJme`aDda65",
  "a`AR93)Y3>Ro%HgPK}MNmmgUdNv2g-PRVVTQ",
  "",
].join("\n") + "\n";

test("patchProblem refuses a binary entry by default, and admits one only when the worker's apply path opts in", () => {
  for (const patch of [BINARY_ADD, BINARY_MODIFY, BINARY_DELETE, BINARY_RENAME, DELETE_NO_BODY]) {
    assert.equal(patchProblem(patch), "patch has binary content");
    assert.equal(patchProblem(patch, true), null);
  }
  assert.equal(patchProblem(`${head}new file mode 100644\nindex 0000000..e69de29\n--- /dev/null\n+++ b/x\n`), null);
});

test("postimages reads each binary entry's full postimage, keyed by the path it leaves in the tree", () => {
  assert.equal(postimages(BINARY_ADD)?.get("added.bin"), ADD_POST);
  assert.equal(postimages(BINARY_MODIFY)?.get("keep.bin"), KEEP_POST);
  assert.equal(postimages(BINARY_DELETE)?.get("gone.bin"), "0".repeat(40));
  assert.equal(postimages(DELETE_NO_BODY)?.get("gone.bin"), "0".repeat(40));
  assert.ok(postimages(BINARY_RENAME)?.has("big2.bin"));
  assert.equal(postimages(`${BINARY_ADD}diff --git a/x.bin b/x.bin\nGIT binary patch\nliteral 0\nHcmV?d00001\n\n`), null);
});

test("postimages reads no abbreviated index line, for a preimage or a postimage", () => {
  assert.equal(postimages(BINARY_MODIFY.replace(KEEP_POST, KEEP_POST.slice(0, 7))), null);
  assert.equal(postimages(BINARY_MODIFY.replace(KEEP_PRE, KEEP_PRE.slice(0, 7))), null);
});

test("a binary file is applied byte for byte", async () => {
  const t = taskDir(false);
  try {
    assert.equal(await applyPatch(BINARY_ADD, t.src, t.dir), null);
    assert.deepEqual(readFileSync(join(t.src, "added.bin")), ADD_BYTES);
    writeFileSync(join(t.src, "keep.bin"), KEEP_BASE);
    assert.equal(await applyPatch(BINARY_MODIFY, t.src, t.dir), null);
    assert.deepEqual(readFileSync(join(t.src, "keep.bin")), KEEP_NEW);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a binary deletion removes the file, and a binary rename moves it with its new bytes", async () => {
  const t = taskDir(false);
  try {
    writeFileSync(join(t.src, "gone.bin"), GONE_BASE);
    assert.equal(await applyPatch(BINARY_DELETE, t.src, t.dir), null);
    assert.equal(existsSync(join(t.src, "gone.bin")), false);
    writeFileSync(join(t.src, "big.bin"), BIG_BASE);
    assert.equal(await applyPatch(BINARY_RENAME, t.src, t.dir), null);
    assert.equal(existsSync(join(t.src, "big.bin")), false);
    assert.deepEqual(readFileSync(join(t.src, "big2.bin")), BIG_NEW);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a binary patch that makes a symlink is refused, and no link is written", async () => {
  const t = taskDir(false);
  try {
    const link = BINARY_ADD.replace("new file mode 100644", "new file mode 120000");
    assert.match(patchProblem(link) ?? "", /symlink or special file/);
    assert.match((await applyPatch(link, t.src, t.dir)) ?? "", /^patch refused: patch touches a symlink or special file$/);
    assert.equal(existsSync(join(t.src, "added.bin")), false);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a binary patch whose path leaves the tree is refused before git writes anything", async () => {
  const t = taskDir(false);
  try {
    const escape = BINARY_ADD.replaceAll("added.bin", "../added.bin");
    assert.match(patchProblem(escape) ?? "", /outside the tree/);
    assert.match((await applyPatch(escape, t.src, t.dir)) ?? "", /^patch refused: patch path outside the tree$/);
    assert.equal(existsSync(join(t.dir, "added.bin")), false);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a binary entry with no index line is refused before git writes anything", async () => {
  const t = taskDir(false);
  try {
    const noIndex = "diff --git a/x.bin b/x.bin\nGIT binary patch\nliteral 0\nHcmV?d00001\n\n";
    assert.match((await applyPatch(noIndex, t.src, t.dir)) ?? "", NO_INDEX_REFUSAL);
    assert.equal(existsSync(join(t.src, "x.bin")), false);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a binary entry whose index line is abbreviated, as preimage or postimage, is refused before git writes anything", async () => {
  const t = taskDir(false);
  try {
    assert.match((await applyPatch(BINARY_ADD.replace(ADD_POST, ADD_POST.slice(0, 7)), t.src, t.dir)) ?? "", NO_INDEX_REFUSAL);
    assert.equal(existsSync(join(t.src, "added.bin")), false);
    writeFileSync(join(t.src, "keep.bin"), KEEP_BASE);
    assert.match((await applyPatch(BINARY_MODIFY.replace(KEEP_PRE, KEEP_PRE.slice(0, 7)), t.src, t.dir)) ?? "", NO_INDEX_REFUSAL);
    assert.deepEqual(readFileSync(join(t.src, "keep.bin")), KEEP_BASE);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a binary patch whose full postimage is wrong is refused, and the tree is left as it was", async () => {
  const t = taskDir(false);
  try {
    writeFileSync(join(t.src, "keep.bin"), KEEP_BASE);
    const wrong = BINARY_MODIFY.replace(KEEP_POST, "deadbeef".padEnd(40, "0"));
    assert.match((await applyPatch(wrong, t.src, t.dir)) ?? "", /^patch does not apply: /);
    assert.deepEqual(readFileSync(join(t.src, "keep.bin")), KEEP_BASE);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a binary file must hash to the postimage its index names: a symlink is refused and a deletion must leave nothing", () => {
  const t = taskDir(false);
  try {
    const file = join(t.src, "added.bin");
    const link = join(t.src, "link.bin");
    writeFileSync(file, ADD_BYTES);
    assert.equal(binaryProblem(file, ADD_POST), null);
    assert.equal(binaryProblem(file, ADD_POST.slice(0, 7)), null);
    writeFileSync(file, bytes("new\0\0\0add\xfe"));
    assert.match(binaryProblem(file, ADD_POST) ?? "", REFUSED_BINARY);
    symlinkSync(join(t.src, "added.bin"), link);
    writeFileSync(file, ADD_BYTES);
    assert.match(binaryProblem(link, ADD_POST) ?? "", REFUSED_BINARY);
    assert.match(binaryProblem(join(t.src, "missing.bin"), ADD_POST) ?? "", REFUSED_BINARY);
    assert.equal(binaryProblem(join(t.src, "missing.bin"), "0".repeat(40)), null);
    assert.match(binaryProblem(file, "0".repeat(40)) ?? "", REFUSED_BINARY);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a path whose parent is now a file is absent: a deletion verifies, and a postimage is a mismatch", () => {
  const t = taskDir(false);
  try {
    writeFileSync(join(t.src, "parent"), "x");
    assert.equal(binaryProblem(join(t.src, "parent", "gone.bin"), "0".repeat(40)), null);
    assert.match(binaryProblem(join(t.src, "parent", "added.bin"), ADD_POST) ?? "", REFUSED_BINARY);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("an applied file over the cap is refused by its size, before it is hashed", () => {
  const t = taskDir(false);
  try {
    // The postimage is the true hash of this file, so only the size check can refuse it.
    const size = PATCH_MAX_BYTES + 1;
    const file = join(t.src, "huge.bin");
    writeFileSync(file, Buffer.alloc(size));
    const post = createHash("sha1").update(`blob ${size}\0`).update(Buffer.alloc(size)).digest("hex");
    assert.match(binaryProblem(file, post) ?? "", REFUSED_BINARY);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a binary deletion with no GIT binary patch body still deletes the file", async () => {
  const t = taskDir(false);
  try {
    writeFileSync(join(t.src, "gone.bin"), bytes("a\0b"));
    assert.equal(await applyPatch(DELETE_NO_BODY, t.src, t.dir), null);
    assert.equal(existsSync(join(t.src, "gone.bin")), false);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a binary entry declaring a result over the cap is refused before git writes anything", async () => {
  const t = taskDir(false);
  try {
    const literal = BINARY_ADD.replace("literal 10", `literal ${PATCH_MAX_BYTES + 1}`);
    assert.match((await applyPatch(literal, t.src, t.dir)) ?? "", TOO_LARGE_REFUSAL);
    assert.equal(existsSync(join(t.src, "added.bin")), false);
    // A delta's stored size is 110 bytes, but its header names a 2 MiB result.
    assert.match(binarySizeProblem(BIG_DELTA) ?? "", TOO_LARGE_REFUSAL);
    assert.match((await applyPatch(BIG_DELTA, t.src, t.dir)) ?? "", TOO_LARGE_REFUSAL);
    assert.equal(existsSync(join(t.src, "big.bin")), false);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

// A literal's result is its declared size, which the aggregate sums, so two literals over the cap hit the aggregate first. A
// delta's result is the size its header names, which can be far larger than its stored size, so only deltas reach the forward total.
test("binary entries that each fit under the cap are refused together when their delta results add up over it", () => {
  const near = Math.floor(PATCH_MAX_BYTES * 0.6);
  const first = entry("first.bin", block("delta", deltaOf(near)), block("literal", Buffer.alloc(0)));
  const second = entry("second.bin", block("delta", deltaOf(near)), block("literal", Buffer.alloc(0)));
  assert.equal(binarySizeProblem(first), null);
  assert.equal(binarySizeProblem(second), null);
  assert.match(binarySizeProblem(first + second) ?? "", TOTAL_REFUSAL);
});

test("the declared data of all blocks together over the cap is refused before git writes anything, though each block is under its caps", async () => {
  const t = taskDir(false);
  try {
    const near = Buffer.alloc(Math.floor(PATCH_MAX_BYTES * 0.6));
    const nothing = block("literal", Buffer.alloc(0));
    const one = entry("a.bin", block("literal", near), nothing);
    const two = entry("b.bin", block("literal", near), nothing);
    assert.equal(binarySizeProblem(one), null);
    assert.match(binarySizeProblem(one + two) ?? "", AGGREGATE_REFUSAL);
    assert.match((await applyPatch(one + two, t.src, t.dir)) ?? "", AGGREGATE_REFUSAL);
    assert.equal(existsSync(join(t.src, "a.bin")), false);
    assert.equal(existsSync(join(t.dir, "change.patch")), false);
    // The same across the reverse blocks, which are each under the cap too.
    const reverse = entry("c.bin", nothing, block("literal", near));
    assert.match(binarySizeProblem(reverse + entry("d.bin", nothing, block("literal", near))) ?? "", AGGREGATE_REFUSAL);
    // A body that decodes to more than the cap counts at its decoded length, though it declares only 10 bytes.
    const raw: string[] = ["literal 10"];
    for (let i = 0; i < PATCH_MAX_BYTES + 52; i += 52) raw.push(base85Line(Buffer.alloc(52)));
    raw.push("");
    assert.match(binarySizeProblem(entry("e.bin", raw, nothing)) ?? "", AGGREGATE_REFUSAL);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a block whose body does not inflate to its declared size, or is malformed base85, is refused before git writes anything", async () => {
  const t = taskDir(false);
  try {
    const empty = block("literal", Buffer.alloc(0));
    const valid = entry("a.bin", block("literal", Buffer.alloc(10)), empty);
    assert.equal(binarySizeProblem(valid), null);
    const short = entry("a.bin", block("literal", Buffer.alloc(5), 10), empty);
    const long = entry("a.bin", block("literal", Buffer.alloc(12), 10), empty);
    const malformed = block("literal", Buffer.alloc(10));
    malformed[1] = `${malformed[1]!.slice(0, 3)}"${malformed[1]!.slice(4)}`;
    const bad = entry("a.bin", malformed, empty);
    for (const patch of [short, long, bad]) {
      assert.match(binarySizeProblem(patch) ?? "", BAD_BODY_REFUSAL);
      assert.match((await applyPatch(patch, t.src, t.dir)) ?? "", BAD_BODY_REFUSAL);
    }
    assert.equal(existsSync(join(t.src, "a.bin")), false);
    assert.equal(existsSync(join(t.dir, "change.patch")), false);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a binary entry with no readable declared size, or a delta body that does not hold it, is refused before git writes anything", async () => {
  const t = taskDir(false);
  try {
    assert.match((await applyPatch(BINARY_ADD.replace("literal 10\n", ""), t.src, t.dir)) ?? "", NO_SIZE_REFUSAL);
    assert.match((await applyPatch(BIG_DELTA.replace("delta 110", "delta 109"), t.src, t.dir)) ?? "", BAD_BODY_REFUSAL);
    assert.match((await applyPatch(BIG_DELTA.replace("zcmWN=%MpSw", "zcmWN=%MpSw "), t.src, t.dir)) ?? "", BAD_BODY_REFUSAL);
    assert.equal(existsSync(join(t.src, "added.bin")), false);
    assert.equal(existsSync(join(t.src, "big.bin")), false);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

// A delta whose source size is an overlong varint: seven continuation bytes, then a byte that ends the eighth. Its result size, the
// 1 MiB + 1 that follows, is what the old reading skipped past: it read the trailing 00 as a result of 0 and so charged nothing.
test("a delta whose source-size header is overlong is refused before git writes anything, though a result size follows it", async () => {
  const t = taskDir(false);
  try {
    const overlong = Buffer.from([0x80, 0x80, 0x84, 0x80, 0x80, 0x80, 0x80, 0x00, ...deltaOf(PATCH_MAX_BYTES + 1).subarray(1)]);
    const forward = entry("big.bin", block("delta", overlong), block("literal", Buffer.alloc(0)));
    const reverse = entry("big.bin", block("literal", Buffer.alloc(0)), block("delta", overlong));
    assert.match(binarySizeProblem(forward) ?? "", BAD_BODY_REFUSAL);
    assert.match(binarySizeProblem(reverse) ?? "", BAD_BODY_REFUSAL);
    assert.match((await applyPatch(forward, t.src, t.dir)) ?? "", BAD_BODY_REFUSAL);
    assert.equal(existsSync(join(t.src, "big.bin")), false);
    assert.equal(existsSync(join(t.dir, "change.patch")), false);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a binary deletion whose reverse block declares a result over the cap is refused before git writes anything", async () => {
  const t = taskDir(false);
  try {
    writeFileSync(join(t.src, "gone.bin"), GONE_BASE);
    // The forward block is empty, as a deletion's is. git inflates the reverse block too, so its 64 MiB declaration is what it would allocate.
    const bomb = BINARY_DELETE.replace("literal 7\n", "literal 67108864\n");
    assert.match(binarySizeProblem(bomb) ?? "", REVERSE_TOO_LARGE_REFUSAL);
    assert.match((await applyPatch(bomb, t.src, t.dir)) ?? "", REVERSE_TOO_LARGE_REFUSAL);
    assert.deepEqual(readFileSync(join(t.src, "gone.bin")), GONE_BASE);
    assert.equal(existsSync(join(t.dir, "change.patch")), false);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a binary entry whose reverse delta names a result over the cap is refused before git writes anything", async () => {
  const t = taskDir(false);
  try {
    // BIG_DELTA's first block names a 2 MiB result. Here it is the reverse block, behind a small forward literal.
    const reverse = BIG_DELTA.replace("GIT binary patch\ndelta 110", "GIT binary patch\nliteral 0\nHcmV?d00001\n\ndelta 110");
    assert.match(binarySizeProblem(reverse) ?? "", REVERSE_TOO_LARGE_REFUSAL);
    assert.match((await applyPatch(reverse, t.src, t.dir)) ?? "", REVERSE_TOO_LARGE_REFUSAL);
    assert.equal(existsSync(join(t.src, "big.bin")), false);
    assert.equal(existsSync(join(t.dir, "change.patch")), false);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("reverse delta results that each fit under the cap are refused together when they add up over it", () => {
  const near = Math.floor(PATCH_MAX_BYTES * 0.6);
  const first = entry("gone.bin", block("literal", Buffer.alloc(0)), block("delta", deltaOf(near)));
  const second = entry("other.bin", block("literal", Buffer.alloc(0)), block("delta", deltaOf(near)));
  assert.equal(binarySizeProblem(first), null);
  assert.equal(binarySizeProblem(second), null);
  assert.match(binarySizeProblem(first + second) ?? "", REVERSE_TOTAL_REFUSAL);
});

test("a binary index line with 64-digit (SHA-256) IDs, as preimage or postimage, is refused before git writes anything", async () => {
  const t = taskDir(false);
  try {
    const addWide = BINARY_ADD.replace(`index ${"0".repeat(40)}..${ADD_POST}`, `index ${"0".repeat(64)}..${"a".repeat(64)}`);
    assert.notEqual(addWide, BINARY_ADD);
    assert.equal(postimages(addWide), null);
    assert.match((await applyPatch(addWide, t.src, t.dir)) ?? "", NO_INDEX_REFUSAL);
    assert.equal(existsSync(join(t.src, "added.bin")), false);
    writeFileSync(join(t.src, "keep.bin"), KEEP_BASE);
    const preWide = BINARY_MODIFY.replace(KEEP_PRE, "b".repeat(64));
    assert.notEqual(preWide, BINARY_MODIFY);
    assert.equal(postimages(preWide), null);
    assert.match((await applyPatch(preWide, t.src, t.dir)) ?? "", NO_INDEX_REFUSAL);
    assert.deepEqual(readFileSync(join(t.src, "keep.bin")), KEEP_BASE);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a git that cannot start says nothing about the patch: it is not a refusal the gate asks a person about", async () => {
  const t = taskDir(false);
  const path = process.env.PATH;
  try {
    process.env.PATH = join(t.dir, "no-such-bin");
    const summary = (await applyPatch(change, t.src, t.dir)) ?? "";
    assert.match(summary, /^patch could not be tried: /);
    assert.doesNotMatch(summary, /^patch (?:refused|does not apply):/);
    process.env.PATH = path;
    // git ran and judged the patch: that stays a refusal of the patch.
    writeFileSync(join(t.src, "a.txt"), "other\n");
    assert.match((await applyPatch(change, t.src, t.dir)) ?? "", /^patch does not apply: /);
  } finally {
    process.env.PATH = path;
    rmSync(t.dir, { recursive: true, force: true });
  }
});
