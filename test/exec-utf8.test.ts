import { test } from "node:test";
import assert from "node:assert/strict";
import { exec } from "../src/github/exec.ts";

test("exec keeps a character that is split across two output chunks", async () => {
  // The child writes the first byte of a two-byte character, waits, then writes the second, on both streams.
  const child = `const b = Buffer.from("é");
    process.stdout.write(b.subarray(0, 1)); process.stderr.write(b.subarray(0, 1));
    setTimeout(() => { process.stdout.write(b.subarray(1)); process.stderr.write(b.subarray(1)); }, 200);`;
  const r = await exec(process.execPath, ["--no-warnings", "-e", child]);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "é");
  assert.equal(r.stderr, "é");
});
