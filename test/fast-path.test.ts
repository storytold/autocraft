// The path from approval to merge of a clean PR: the steps that do not need CI's answer run while CI runs, and our own merge of the base
// that leaves the PR's own diff alone owes no step again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decidePr } from "../src/core/decide.ts";
import { sameAfterCleanMerge } from "../src/review/own-diff.ts";
import { HEAD, prFacts } from "./world.ts";

const kinds = (f: Parameters<typeof decidePr>[0]): string[] => decidePr(f).actions.map((a) => a.kind);

test("an approved PR gets its pre-merge review and Verify while CI runs, and merges only on green CI", () => {
  const running = { ci: "pending" as const, verification: null };
  const first = decidePr(prFacts({ ...running, premerge: null }));
  assert.equal(first.state, "waiting-ci");
  assert.ok(first.actions.some((a) => a.kind === "premerge"), "the pre-merge review does not wait for CI");
  assert.ok(!first.actions.some((a) => a.kind === "verify"), "Verify waits for the pre-merge review, so it runs once on the head that merges");
  const reviewed = prFacts(running);
  assert.ok(kinds(reviewed).includes("verify"), "Verify runs while CI runs once the pre-merge review is clean");
  assert.ok(!kinds(reviewed).includes("merge"));
  assert.equal(decidePr(prFacts({ ci: "pending" })).state, "waiting-ci", "both results in, CI still running: not ready to merge");
  assert.equal(decidePr(prFacts({})).state, "ready");
  assert.ok(!kinds(prFacts({ ci: "failure", premerge: null })).includes("premerge"), "red CI: no pre-merge review");
});

test("our clean merge of the base that only moves the PR's lines keeps its own diff, and Verify's result carries to the new head", () => {
  const file = (body: string) => `diff --git a/docs/catalog.md b/docs/catalog.md\nindex 1..2 100644\n--- a/docs/catalog.md\n+++ b/docs/catalog.md\n${body}`;
  // One hunk before; after the base added lines between the PR's two additions, two hunks, and the blank line aligned on the other side.
  const before = file("@@ -10,6 +10,9 @@\n a\n+## one\n+\n b\n c\n+## two\n d\n");
  const after = file("@@ -10,3 +10,4 @@\n a\n+\n+## one\n b\n@@ -20,3 +21,4 @@\n x\n+## two\n d\n");
  assert.ok(sameAfterCleanMerge(before, after));
  assert.ok(!sameAfterCleanMerge(before, after.replace("+## two", "+## three")), "a changed line of the PR's");
  assert.ok(!sameAfterCleanMerge(before, `${after}diff --git a/src/x.rs b/src/x.rs\n--- a/src/x.rs\n+++ b/src/x.rs\n@@ -1 +1 @@\n-a\n+b\n`), "a file the PR did not change before");

  const carried = decidePr(prFacts({ verification: null, verifyCarry: { from: "h0", state: "passed", kind: "build", summary: null, inconclusive: false } }));
  const v = carried.actions.find((a) => a.kind === "verify");
  assert.equal(v?.head, HEAD);
  assert.equal(v?.params?.bucket, "carry");
});
