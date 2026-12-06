// The manifest reader fails closed: text TOML does not allow is an error, never a value the caller then trusts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseToml } from "../src/core/toml.ts";

const ok = (text: string) => { const r = parseToml(text); assert.ok(r.ok, `${JSON.stringify(text)} should parse`); return r.ok ? r.data : {}; };
const bad = (text: string) => assert.equal(parseToml(text).ok, false, `${JSON.stringify(text)} should be refused`);

test("numbers and date-times that TOML spells are kept as their text", () => {
  const d = ok("a = 1_000\nb = 0x1F\nc = 3.14\nd = 1e5\ne = +inf\nf = 1979-05-27 07:32:00\ng = 1979-05-27T07:32:00Z\nh = 07:32\ni = 0\n");
  assert.deepEqual({ ...d }, { a: "1_000", b: "0x1F", c: "3.14", d: "1e5", e: "+inf", f: "1979-05-27 07:32:00", g: "1979-05-27T07:32:00Z", h: "07:32", i: "0" });
});

test("a bare value that is no number, date or boolean is refused", () => {
  for (const v of ["abc", "01", "1__0", "_1", "1.", ".5", "0x", "-0x1", "0b102", "true1", "+inf1", "1-2", "2020-13-45", "24:00:00"]) bad(`a = ${v}\n`);
});

test("a date must be a real calendar day", () => {
  for (const v of ["2023-02-29", "1900-02-29", "2024-04-31", "2023-11-31", "2023-02-29T07:32:00Z"]) bad(`a = ${v}\n`);
  assert.equal(ok("a = 2024-02-29\n").a, "2024-02-29");
  assert.equal(ok("a = 2000-02-29\n").a, "2000-02-29");
});

test("an inline table may end with a comma", () => {
  assert.deepEqual({ ...(ok("a = {b = 1, c = 2,}\n").a as object) }, { b: "1", c: "2" });
  assert.deepEqual({ ...(ok("a = {\n  b = 1,\n}\n").a as object) }, { b: "1" });
  bad("a = {,}\n");
  bad("a = {b = 1,,}\n");
});

test("control characters are refused in strings and comments, a tab is not", () => {
  bad('a = "x\u0001"\n');
  bad("a = 'x\u007f'\n");
  bad("# note\u0001\na = 1\n");
  bad('a = """x\ry"""\n'.replace("\r", "\u0001"));
  assert.equal(ok('a = "x\ty"\n').a, "x\ty");
  assert.equal(ok('a = """x\ny"""\n').a, "x\ny");
});

test("a multi-line literal string takes at most two quotes before its closing three", () => {
  assert.equal(ok("a = '''x'''\n").a, "x");
  assert.equal(ok("a = '''x'''''\n").a, "x''");
  bad("a = '''x''''''\n");
});
