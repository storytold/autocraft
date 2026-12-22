// A review finding's file and line must be a line of a file at a head the review read (src/task/review/lint.ts): one that is not
// goes back to the session with the posted-text problems, and a location the fix turn left is removed from the finding, which
// keeps its text, so a follow-up issue never points at a place that does not exist. The finding is still told by the location its
// review gave: which file it is about, and which part of the item it restates.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Db } from "../src/db/index.ts";
import { loadOwners } from "../src/owners.ts";
import type { ItemEvent, ItemRow, Part } from "../src/item/contract.ts";
import { applyIntent } from "../src/item/reduce.ts";
import type { SessionInput, SessionReport, Task } from "../src/task/contract.ts";
import { findingsOf, reviewKind } from "../src/task/kinds/review.ts";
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

const NOW = "2026-11-29T10:00:00.000Z";
const MIRA = { login: "mira", at: NOW, via: "github" as const };
/** The PR deletes src/old.rs and changes src/lib.rs, which has 40 lines at the head. */
const DIFF = "diff --git a/src/old.rs b/src/old.rs\ndeleted file mode 100644\n--- a/src/old.rs\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\ndiff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-x\n+y\n";
const tree = deps({ [HEAD]: { "src/lib.rs": 40 } });

const approvedRow = (parts: Part[] = []): ItemRow => ({
  item: { repo: "demo", number: 7 }, kind: "pr", state: "working", goal: "merge", fullReview: false, started: MIRA, approved: MIRA, acceptedHead: HEAD, seenHead: null,
  weight: 5, parts, authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null,
  parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: NOW,
});
const part = (n: number, over: Partial<Part>): Part => ({ n, title: `Part ${n}`, source: "review", blocking: true, state: "fixed", ...over });

/** The row after a review whose fix turn left its report as it was: the lint, its removal, the review kind's end and the reducer. */
async function reviewed(row: ItemRow, scope: Task["scope"], trigger: Task["trigger"], findings: object[], more: object = {}) {
  const t = { ...task, kind: "review", scope, trigger, pushes: false, instruction: null, requestedBy: null, state: "running" } as Task;
  const r = { ...report(findings), ...more } as SessionReport;
  const stripped = stripReview(r, await lintReview(db, t, r, { ...opts, stage: "fix" }, tree));
  const input = { task: t, item: { title: "Tidy up", body: "", comments: [] }, diff: DIFF, ciLogs: [], instruction: "", parts: row.parts, ownerStatements: [], earlier: null, context: null } as SessionInput;
  const end = reviewKind.end(t, stripped, input);
  assert.ok(end.end === "outcome" && end.outcome === "replied", JSON.stringify(end));
  const facts = { kind: "pr", row, tries: {}, github: { head: HEAD } } as unknown as Parameters<typeof applyIntent>[2]["facts"];
  const after = applyIntent(row, { item: row.item, at: NOW, kind: "run-ended", taskId: t.id, runId: 1 } as ItemEvent, { facts, task: t, end });
  return { row: after.row, end, effects: after.effects };
}
const states = (r: ItemRow) => r.parts.map((p) => `${p.n}:${p.state}`);

test("a pre-merge finding whose refused location is in a file the PR changes is fixed before the merge, and the location shows nowhere", async () => {
  const { row, end, effects } = await reviewed(approvedRow(), "pre-merge", {}, [
    { title: "Leftover of the deleted file", detail: "d", class: null, file: "src/old.rs", line: 3 },
    { title: "Unclear name", detail: "d", class: null, file: "src/lib.rs", line: 999 },
    { title: "Elsewhere", detail: "d", class: null, file: "src/missing.rs", line: 3 },
  ]);
  assert.deepEqual(states(row), ["1:planned", "2:planned", "3:listed"], "only the finding in no changed file waits for the merge");
  assert.ok(end.result?.reply && end.result.prReview, "the review is posted");
  assert.doesNotMatch(JSON.stringify([row.parts, end.result.reply, end.result.prReview, effects]), /old\.rs|lib\.rs|missing\.rs/, "neither the parts nor the post name a refused location");
});

test("a fix check's finding whose location is refused names the part it restates, also one stored without a location", async () => {
  const finding = { title: "Drops the last row", detail: "still dropped", class: "regression", file: "src/old.rs", line: 3 };
  const check = { fixTask: 12, parts: [1, 2] };
  for (const [stored, at] of [["with", { file: "src/old.rs", line: 3 }], ["without", {}]] as const) {
    const before = approvedRow([part(1, { title: finding.title, ...at }), part(2, {})]);
    const { row } = await reviewed(before, "fix-check", check, [finding]);
    assert.deepEqual(states(row), ["1:planned", "2:fixed"], `the part stored ${stored} its location is planned again, with no second one`);
    assert.equal(row.parts[0]!.checkFailed, 1);
  }
  // Two defects with one title: the part stored without a location takes one of them, the other is a part of its own.
  const two = await reviewed(approvedRow([part(1, { title: finding.title }), part(2, {})]), "fix-check", check, [finding, { ...finding, line: 8 }]);
  assert.deepEqual(states(two.row), ["1:planned", "2:fixed", "4:planned"], "numbered by its place in the report");
  // The same with the part named by the first finding; and one finding listed twice takes one part, not both that have its title.
  const named = await reviewed(approvedRow([part(1, { title: finding.title }), part(2, {})]), "fix-check", check, [{ ...finding, title: "In other words", part: 1 }, { ...finding, line: 8 }]);
  assert.deepEqual(states(named.row), ["1:planned", "2:fixed", "4:planned"], "a named part is not the other finding's");
  const same = [part(1, { title: finding.title }), part(2, { title: finding.title })];
  assert.deepEqual(states((await reviewed(approvedRow(same), "fix-check", check, [finding, finding])).row), ["1:planned", "2:fixed"]);
  // A finding with no location is the targeted part, though an untargeted one has its title too: that one is the refused finding's.
  const beside = await reviewed(approvedRow([same[0]!, { ...same[1]!, state: "listed" }]), "fix-check", { ...check, parts: [1] }, [{ ...finding, file: undefined, line: undefined }, finding]);
  assert.deepEqual(states(beside.row), ["1:planned", "2:planned"]);
});

test("findings of one report with one title and different refused locations are parts of their own, and a later review adds none of them again", async () => {
  const found = [3, 8].map((line) => ({ title: "Drops a row", detail: `at ${line}`, class: "regression", file: "src/old.rs", line }));
  const first = await reviewed(approvedRow(), "final", {}, found);
  assert.deepEqual(first.row.parts.map((p) => p.detail), ["at 3", "at 8"]);
  const second = await reviewed(first.row, "final", {}, found);
  assert.equal(second.row.parts.length, 2, "the same two findings are the two parts");
  const third = await reviewed(first.row, "final", {}, [...found, { ...found[0]!, line: 12 }]);
  assert.equal(third.row.parts.length, 3, "a third defect is a new part");
  // One of the two without a location, from the first review on or only later: each review still finds the same two parts.
  const mixed = [{ ...found[0]!, file: undefined, line: undefined }, found[1]!];
  for (const start of [approvedRow(), first.row]) {
    let row = start;
    for (let i = 0; i < 3; i++) row = (await reviewed(row, "final", {}, mixed)).row;
    assert.equal(row.parts.length, 2, "a repeated review adds no part");
  }
});

test("a fresh check confirms the blocker its finding restates though the finding's location is refused", async () => {
  const verify = { want: "drop" as const, head: HEAD, by: MIRA.login, at: NOW };
  const finding = { title: "Drops the last row", detail: "d", class: "regression", file: "src/old.rs", line: 3 };
  for (const at of [{ file: "src/old.rs", line: 3 }, {}]) {
    const before = approvedRow([part(1, { title: finding.title, class: "regression", state: "listed", verify, ...at })]);
    // The finding's word counts over a report that also lists the part as clear.
    const { row } = await reviewed(before, "final", { verify: [1] }, [finding], { verified_clear: [1] });
    assert.deepEqual(states(row), ["1:listed"], "the blocker is neither dropped nor listed twice");
    assert.equal(row.parts[0]!.verify?.verdict, "confirmed");
    assert.equal(row.parts[0]!.verify?.unclear, undefined, "as the finding it restates, not for want of a reading");
  }
  // Another listed part has the same title: the refused finding is the part under check, whether it names it or not.
  const two = approvedRow([part(1, { title: finding.title, state: "listed" }), part(2, { title: finding.title, state: "listed", verify })]);
  for (const f of [finding, { ...finding, part: 2 }]) {
    const { row } = await reviewed(two, "final", { verify: [2] }, [f], { verified_clear: [2] });
    assert.deepEqual([states(row), row.parts[1]!.verify?.verdict], [["1:listed", "2:listed"], "confirmed"]);
  }
  // A finding that does not block confirms nothing, so it does not take the part from the one that does.
  const minor = { ...finding, class: null, file: undefined, line: undefined };
  const read = async (findings: object[]) => (await reviewed(approvedRow([two.parts[1]!]), "final", { verify: [2] }, findings, { verified_clear: [2] })).row;
  const beside = await read([minor, finding]);
  assert.deepEqual([states(beside), beside.parts[0]!.verify?.verdict], [["2:listed"], "confirmed"], "the blocker is the part it confirmed, not one more");
  const refused = await read([{ ...finding, class: null, detail: "minor", line: 8 }, finding]);
  assert.deepEqual([states(refused), refused.parts[0]!.verify?.verdict, refused.parts[1]?.detail], [["2:listed", "3:listed"], "confirmed", "minor"], "only the other finding is a new part");
  assert.equal((await read([{ ...finding, class: null }])).parts[0]!.state, "dropped", "alone it leaves the part to the check's word");
});
