import assert from "node:assert/strict";
import { test } from "node:test";
import { computeFacts, type FactSources } from "../src/task/review/facts.ts";

const HEAD = "a".repeat(40), PIN = "b".repeat(40), ACTION = "c".repeat(40);

const diff = [
  "diff --git a/src/parse.rs b/src/parse.rs",
  "--- a/src/parse.rs",
  "+++ b/src/parse.rs",
  "@@ -1,12 +1,6 @@",
  " #[cfg(test)]",
  " mod tests {",
  "-    #[test]",
  "-    fn rejects_empty_input() {",
  "-        assert!(parse(\"\").is_err());",
  "-    }",
  "-",
  "     #[test]",
  "     fn parses_one() {",
  "-        assert_eq!(parse(\"1\"), Ok(1));",
  "+        assert_eq!(parse(\"1\").unwrap(), 1);",
  "     }",
  " }",
  "diff --git a/Cargo.toml b/Cargo.toml",
  "--- a/Cargo.toml",
  "+++ b/Cargo.toml",
  "@@ -3,1 +3,1 @@",
  `-lib = { git = "https://github.com/acme/lib", rev = "${"d".repeat(40)}" }`,
  `+lib = { git = "https://github.com/acme/lib", rev = "${PIN}" }`,
  "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
  "--- a/.github/workflows/ci.yml",
  "+++ b/.github/workflows/ci.yml",
  "@@ -5,3 +5,2 @@",
  `       - uses: actions/checkout@${ACTION}`,
  "-      - run: cargo clippy -- -D warnings",
  "       - run: cargo test",
  "",
].join("\n");

test("the facts name a removed test, a pin that is only on an open pull request, and a failed check next to the description's claim", async () => {
  const replies: Record<string, string> = {
    "repos/acme/lib": JSON.stringify({ defaultBranch: "main", private: false }),
    [`repos/acme/lib/compare/main...${PIN}`]: "diverged",
    [`repos/acme/lib/commits/${PIN}/pulls`]: JSON.stringify([{ number: 41, state: "open", merged: false }]),
    [`repos/acme/app/commits/${HEAD}/check-runs?per_page=100`]: JSON.stringify({ total: 3, runs: [
      { id: 7, name: "gate (ubuntu)", suite: 1, status: "completed", conclusion: "failure", url: "https://github.com/acme/app/actions/runs/1/job/7" },
      { id: 8, name: "fmt", suite: 1, status: "completed", conclusion: "success", url: null },
      { id: 9, name: "gate (ubuntu)", suite: 2, status: "completed", conclusion: "success", url: null },
    ] }),
    [`repos/acme/app/commits/${HEAD}/status`]: "[]",
    "repos/acme/app/actions/jobs/7": "Run tests\n",
  };
  const sources: FactSources = {
    api: async (path) => { const r = replies[path]; if (r === undefined) throw new Error(`HTTP 404: Not Found (${path})`); return r; },
    git: async () => null,
  };
  const facts = await computeFacts({
    repo: "app", number: 9, slug: "acme/app", head: HEAD, baseRef: "main", defaultBranch: "main", diff,
    body: "Simplifies the parser. All tests pass locally.", tracked: new Set(["acme/lib"]), now: "2026-12-20T00:00:00Z",
  }, sources);
  assert.ok(facts);
  assert.match(facts, /src\/parse\.rs: rejects_empty_input/, "the removed test is named");
  assert.doesNotMatch(facts, /parses_one/, "a test whose body changed is not removed");
  assert.match(facts, /pins acme\/lib at bbbbbbbb: NOT on main; it is in acme\/lib#41 \(open\)/);
  assert.match(facts, /cargo clippy/, "the removed workflow step is named");
  assert.doesNotMatch(facts, /actions\/checkout/, "an unchanged action pin is not looked up");
  assert.match(facts, /`gate \(ubuntu\)` \(failure; first failed step "Run tests"\)/, "a check of the same name in another suite does not hide the failure");
  assert.match(facts, /The description says: "All tests pass locally\."/);
  assert.match(facts, /Not computed[\s\S]*repository cache/, "what could not be computed is named, and the rest stands");
});

test("a file whose diff is too long to scan is named as not computed, and the other files' facts stand", async () => {
  const big = Array.from({ length: 150_000 }, (_, n) => `+dep${n} = { git = "https://github.com/acme/dep${n}", rev = "${PIN}" }`);
  const huge = ["diff --git a/vendor/Cargo.toml b/vendor/Cargo.toml", "new file mode 100644", "--- /dev/null", "+++ b/vendor/Cargo.toml", "@@ -0,0 +1,150000 @@", ...big].join("\n");
  const sources: FactSources = { api: async () => { throw new Error("HTTP 404: Not Found"); }, git: async () => null };
  const facts = await computeFacts({
    repo: "app", number: 9, slug: "acme/app", head: HEAD, baseRef: "main", defaultBranch: "main", diff: `${huge}\n${diff}`,
    body: "", tracked: new Set(), now: "2026-12-20T00:00:00Z",
  }, sources);
  assert.ok(facts);
  assert.match(facts, /Not computed[\s\S]*over \d+ lines: vendor\/Cargo\.toml/);
  assert.doesNotMatch(facts, /acme\/dep\d/, "no pin of the skipped file is looked up");
  assert.match(facts, /src\/parse\.rs: rejects_empty_input/, "the other files are still read");
});
