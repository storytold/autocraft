import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { findingsOf, formatErrorFindings, lintPlan } from "../src/task/lint/index.ts";
import { goVetFindings } from "../src/task/lint/go.ts";

const PATCH = "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1,3 +1,4 @@\n fn a() {}\n fn b() {}\n+fn c(){ }\n fn d() {}\n";
const diag = (line: number) => JSON.stringify({ reason: "compiler-message", message: { level: "warning", message: "needless", code: { code: "clippy::needless_return" }, spans: [{ file_name: "src/lib.rs", line_start: line, line_end: line, is_primary: true }], rendered: "warning: needless\n" } });

describe("prepush", () => {
  test("a clippy diagnostic counts only on a line the patch added", () => {
    const f = findingsOf(`${diag(1)}\n${diag(3)}\n{"reason":"build-finished","success":true}\n`, "", PATCH);
    assert.deepEqual(f.map((x) => [x.file, x.line, x.code]), [["src/lib.rs", 3, "clippy::needless_return"]]);
  });

  test("under -D warnings an unused import on an untouched line is not a finding, a compile error anywhere is", () => {
    const rustc = (code: string, line: number) => JSON.stringify({ reason: "compiler-message", message: { level: "error", message: "m", code: { code }, spans: [{ file_name: "src/lib.rs", line_start: line, line_end: line, is_primary: true }], rendered: "error\n" } });
    const f = findingsOf(`${rustc("unused_imports", 1)}\n${rustc("E0425", 1)}\n`, "", PATCH);
    assert.deepEqual(f.map((x) => x.code), ["E0425"]);
  });

  test("a file rustfmt cannot parse is a finding and the clippy step stays in the plan", () => {
    const f = formatErrorFindings("@@ src/lib.rs\nerror: expected item, found `}`\n --> b/src/lib.rs:4:1\n");
    assert.deepEqual(f.map((x) => [x.file, x.level]), [["src/lib.rs", "error"]]);
    assert.match(f[0]!.rendered, /expected item/);
    assert.deepEqual(lintPlan(["src/lib.rs"])!.map((s) => s.name), ["fetch deps", "format", "clippy"]);
  });

  test("a failed build without diagnostics is one finding", () => {
    assert.equal(findingsOf("", "error: could not find Cargo.toml", PATCH)[0]!.rendered, "error: could not find Cargo.toml");
  });

  test("a go vet finding counts only on a line the patch added, a type error anywhere, and a failed vet without findings is one", () => {
    const patch = "diff --git a/pkg/a.go b/pkg/a.go\n--- a/pkg/a.go\n+++ b/pkg/a.go\n@@ -1,3 +1,4 @@\n package pkg\n func a() {}\n+func c() { fmt.Printf(\"%d\", \"s\") }\n func d() {}\n";
    const vet = "# example.com/m/pkg\npkg/a.go:1:2: an old finding\npkg/a.go:3:20: fmt.Printf format %d has arg \"s\" of wrong type string\nvet: ./pkg/b.go:9:4: undefined: c2\n";
    const f = goVetFindings(vet, 1, patch);
    assert.deepEqual(f.map((x) => [x.file, x.line, x.typeError]), [["pkg/a.go", 3, false], ["pkg/b.go", 9, true]]);
    assert.equal(goVetFindings("pkg/a.go:1:2: an old finding\n", 1, patch).length, 0, "red main: a finding on an untouched line is not the change's");
    assert.equal(goVetFindings("a.go:3:1: another file's finding\nsub/pkg/a.go:3:1: and another's\n", 1, patch).length, 0, "the same line of another file is not the change's");
    assert.equal(goVetFindings("./pkg/a.go:3:20: x\n/src/pkg/a.go:3:20: y\n", 1, patch).length, 2, "go vet's ./ and /src/ names are the repository's paths");
    assert.equal(goVetFindings("go: inconsistent vendoring in /src\n", 1, patch).length, 1);
    assert.equal(goVetFindings("", 0, patch).length, 0);
  });
});
