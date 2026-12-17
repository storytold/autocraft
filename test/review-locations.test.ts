// A review finding's file and line must be a line of a file at a head the review read (src/task/review/lint.ts): one that is not
// goes back to the session with the posted-text problems, and a location the fix turn left is removed from the finding, which
// keeps its text, so a follow-up issue never points at a place that does not exist.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Db } from "../src/db/index.ts";
import { loadOwners } from "../src/owners.ts";
import type { SessionReport, Task } from "../src/task/contract.ts";
import { findingsOf } from "../src/task/kinds/review.ts";
import { lintReview, reviewLintDeps, stripReview, type ReviewLintDeps } from "../src/task/review/lint.ts";

const HEAD = "a".repeat(40), PUSHED = "b".repeat(40);
const task = { id: 1, item: { repo: "demo", number: 7 }, headAtStart: HEAD } as unknown as Task;
const db = {} as Db;
const opts = { stage: "first" as const, statements: [], login: null };

/** A tree per head: path → lines; a head with no tree cannot be read. */
const deps = (trees: Record<string, Record<string, number>>, heads = [HEAD]): ReviewLintDeps => ({
  dir: async () => undefined,
  semantic: () => { throw new Error("no reference documentation"); },
  heads: async () => heads,
  lines: async (_repo, hs, path) => {
    if (hs.some((h) => !trees[h])) return undefined;
    const counts = hs.map((h) => trees[h]![path]).filter((n): n is number => n !== undefined);
    return counts.length ? Math.max(...counts) : null;
  },
});

const report = (findings: object[]): SessionReport => ({ outcome: "replied", summary: "Looks fine.", findings } as unknown as SessionReport);

test("a finding's location that is not a line of a file at the reviewed head goes back to the session; one that is, or has no location, does not", async () => {
  const r = report([
    { title: "Off by one", detail: "the loop stops early", blocking: false, file: "src/lib.rs", line: 12 },
    { title: "Wrong file", detail: "cited a file the PR does not have", blocking: false, file: "src/missing.rs", line: 3 },
    { title: "Past the end", detail: "cited a line beyond the file", blocking: false, file: "/work/src/src/lib.rs", line: 999 },
    { title: "No place", detail: "a general remark", blocking: false },
  ]);
  const problems = await lintReview(db, task, r, opts, deps({ [HEAD]: { "src/lib.rs": 40 } }));
  assert.deepEqual(problems.map((p) => p.field).sort(), ["findings.1.file", "findings.2.file"], "only the missing file and the line past the end are refused");
  assert.match(problems.find((p) => p.field === "findings.2.file")!.message, /src\/lib\.rs:999 does not exist[\s\S]*40 lines/, "the path is checked as the item keeps it, and the session is told the file's length");
});

test("a location is checked at the pushed head a steered review also read, and a tree that cannot be read refuses nothing", async () => {
  const r = report([{ title: "New code", detail: "in the pushed commit", blocking: false, file: "src/new.rs", line: 5 }]);
  assert.deepEqual(await lintReview(db, task, r, opts, deps({ [HEAD]: {}, [PUSHED]: { "src/new.rs": 10 } }, [HEAD, PUSHED])), [], "a file the steered push added counts");
  assert.equal((await lintReview(db, task, r, opts, deps({ [HEAD]: {} }))).length, 1, "without the steer it does not");
  assert.deepEqual(await lintReview(db, task, r, opts, deps({})), [], "no head could be read: the location is not refused");
});

test("the path is checked as the item keeps it: whitespace collapsed, as findingsOf does", async () => {
  const r = report([{ title: "Spaced", detail: "a path with a run of spaces", blocking: false, file: "src/my   file.rs", line: 2 }]);
  assert.deepEqual(await lintReview(db, task, r, opts, deps({ [HEAD]: { "src/my file.rs": 5 } })), [], "the collapsed path is the one looked up");
  assert.equal(findingsOf(r.findings)[0]?.file, "src/my file.rs", "and the one the item keeps");
});

test("a location the fix turn left is removed and the finding keeps its text", () => {
  const r = report([
    { title: "Wrong file", detail: "cited a file the PR does not have", blocking: true, file: "src/missing.rs", line: 3 },
    { title: "Kept", detail: "fine", blocking: false, file: "src/lib.rs", line: 1 },
  ]);
  const out = stripReview(r, [{ field: "findings.0.file", message: "src/missing.rs:3 does not exist", text: "src/missing.rs:3" }]);
  const [first, second] = (out.findings ?? []) as unknown as Record<string, unknown>[];
  assert.ok(first && first.title === "Wrong file" && first.detail !== "" && first.blocking === true, "the finding stays, with its text");
  assert.ok(!("file" in first!) && !("line" in first!), "its location is gone");
  assert.equal(second?.file, "src/lib.rs", "another finding keeps its location");
});

test("the default lookup reads AutoCraft's clone at the heads: a missing file is null, a file the most lines any head has, an unreadable head undefined", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "review-locations-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The clone, and a fetch of a head it lacks sent to a folder that does not exist rather than to GitHub.
  const env: Record<string, string> = { AUTOCRAFT_FIXUP_DIR: join(root, "fixups"), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${join(root, "nowhere")}/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/" };
  for (const [k, v] of Object.entries(env)) {
    const prev = process.env[k];
    process.env[k] = v;
    t.after(() => { if (prev === undefined) delete process.env[k]; else process.env[k] = prev; });
  }
  loadOwners(() => ({ rows: [{ name: "demo", owner: "acme" }], home: null }));
  const work = join(root, "work");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  execFileSync("mkdir", ["-p", join(work, "src"), join(root, "fixups", "demo")]);
  git(root, "init", "--quiet", work);
  writeFileSync(join(work, "src", "lib.rs"), "fn a() {}\nfn b() {}\nfn c() {}\n");
  git(work, "add", ".");
  git(work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "one");
  const head = git(work, "rev-parse", "HEAD");
  writeFileSync(join(work, "src", "lib.rs"), "fn a() {}\nfn b() {}\nfn c() {}\nfn d() {}\nfn e() {}\n");
  writeFileSync(join(work, "src", "empty.rs"), "");
  git(work, "add", ".");
  git(work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "two");
  const pushed = git(work, "rev-parse", "HEAD");
  git(root, "init", "--bare", "--quiet", join(root, "fixups", "demo"));
  git(work, "push", "--quiet", join(root, "fixups", "demo"), `HEAD:refs/heads/main`);
  assert.equal(await reviewLintDeps.lines("demo", [head], "src/lib.rs"), 3);
  assert.equal(await reviewLintDeps.lines("demo", [head, pushed], "src/lib.rs"), 5, "a line only the longer steered version has counts");
  assert.equal(await reviewLintDeps.lines("demo", [pushed], "src/empty.rs"), 0, "an empty file has no lines");
  assert.equal(await reviewLintDeps.lines("demo", [head], "src/missing.rs"), null);
  assert.equal(await reviewLintDeps.lines("demo", [head, "f".repeat(40)], "src/missing.rs"), undefined, "a head that cannot be read refuses nothing");
  assert.equal(await reviewLintDeps.lines("unknown-repo", [head], "src/lib.rs"), undefined, "a repo with no known owner is not looked up");
});
