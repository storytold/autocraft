// The audit log a maintainer reads (src/dash/api/admin.ts auditLog): no row of a repo they cannot see, no operator-only action.
import assert from "node:assert/strict";
import { test } from "node:test";
import { auditLog } from "../src/dash/api/admin.ts";
import { addAudit } from "../src/data/control/index.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

const T = "2026-11-01T00:00:00.000Z";
const as = (role: string) => ({
  method: "GET", path: "", params: {}, query: new URLSearchParams(), form: new URLSearchParams(), csrf: "", nonce: "",
  user: { login: "u1", role, canWrite: async (r: string) => r === "app", canRead: async (r: string) => r === "app" },
}) as never;

test("a writer's audit log leaves out rows of repos they cannot write and the abuse protections", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, [{ name: "app", visibility: "private" }, { name: "secret", visibility: "private" }]);
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "app", added_by: "op", added_at: T, pipeline: 1 }, { name: "secret", added_by: "op", added_at: T, pipeline: 1 }]));
  await addAudit(db, [
    { login: "m", action: "merge", target: "app#1", at: T },
    { login: "m", action: "merge", target: "secret#2", at: T },
    { login: "m", action: "fixup-push", target: "secret#3@1a2b3c4d", at: T },
    { login: "m", action: "repo-pipeline", target: "secret", at: T },
    { login: "m", action: "security-scan-start", target: "secret:scan:1", at: T },
    { login: "m", action: "merge-release", target: "merge:secret", at: T },
    { login: "op", action: "abuse-limits", target: null, at: T },
  ]);
  const seen = (await auditLog(db, as("maintainer"))).entries.map((e) => `${e.action} ${e.target}`);
  assert.deepEqual(seen, ["merge app#1"]);
  assert.ok((await auditLog(db, as("operator"))).entries.length > seen.length);
});

test("a maintainer sees their own agent-token and Task Runner rows, and no one else's", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, [{ name: "app", visibility: "private" }]);
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "app", added_by: "op", added_at: T, pipeline: 1 }]));
  await addAudit(db, [
    { login: "u1", action: "mcp-token-create", target: "u1", at: T },
    { login: "u1", action: "runner-approve", target: "u1", at: T },
    { login: "u2", action: "mcp-token-create", target: "u2", at: T },
    { login: "u2", action: "runner-revoke", target: "u2", at: T },
    { login: "op", action: "runner-revoke", target: "u2", at: T },
  ]);
  const seen = (await auditLog(db, as("maintainer"))).entries.map((e) => `${e.login} ${e.action}`);
  assert.ok(seen.includes("u1 runner-approve") && seen.includes("u1 mcp-token-create"), "the maintainer sees their own rows");
  assert.ok(seen.every((s) => !s.startsWith("u2 ")), "no row of another login, u2's included");
  assert.ok(!seen.includes("op runner-revoke"), "an operator's row on another login stays hidden");
  assert.ok((await auditLog(db, as("operator"))).entries.length > seen.length, "an operator reads more rows than a maintainer");
});

test("a maintainer who was an operator sees no credential row they wrote about someone else's token or runner", async () => {
  // Synthetic: u1 was an operator and acted on u2's credentials; now u1 is a maintainer. Only a row whose actor and owner are u1 shows.
  const db = await connectDb(":memory:");
  await putRepos(db, [{ name: "app", visibility: "private" }]);
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "app", added_by: "op", added_at: T, pipeline: 1 }]));
  await addAudit(db, [
    { login: "u1", action: "mcp-token-revoke", target: "u2", at: T },
    { login: "u1", action: "runner-rename", target: "u2", at: T },
    { login: "u2", action: "runner-approve", target: "u1", at: T },
    { login: "u1", action: "runner-scopes", target: "u1", at: T },
  ]);
  const seen = (await auditLog(db, as("maintainer"))).entries.map((e) => `${e.login} ${e.action} ${e.target}`);
  assert.ok(seen.includes("u1 runner-scopes u1"), "a row whose actor and owner are the maintainer shows");
  assert.ok(!seen.includes("u1 mcp-token-revoke u2"), "the maintainer's own action on u2's token stays hidden");
  assert.ok(!seen.includes("u1 runner-rename u2"), "the maintainer's own action on u2's runner stays hidden");
  assert.ok(!seen.includes("u2 runner-approve u1"), "u2's action on the maintainer's runner stays hidden");
});

const asQuery = (role: string, login: string, query: Record<string, string>) => ({
  method: "GET", path: "", params: {}, query: new URLSearchParams(query), form: new URLSearchParams(), csrf: "", nonce: "",
  user: { login, role, canWrite: async (r: string) => r === "app", canRead: async (r: string) => r === "app" },
}) as never;

test("the audit total counts exactly the rows the filter keeps, across pages", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, [{ name: "app", visibility: "private" }]);
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "app", added_by: "op", added_at: T, pipeline: 1 }]));
  await addAudit(db, [
    { login: "u1", action: "mcp-token-create", target: "u1", at: T },
    { login: "u1", action: "runner-approve", target: "u1", at: T },
    { login: "u2", action: "mcp-token-create", target: "u2", at: T },
    { login: "op", action: "runner-revoke", target: "u2", at: T },
    { login: "m", action: "merge", target: "app#1", at: T },
    { login: "m", action: "merge", target: "app#2", at: T },
  ]);
  const all = await auditLog(db, asQuery("maintainer", "u1", {}));
  assert.equal(all.total, all.entries.length, "with no filter and every row on one page, the total is the number of rows shown");
  const paged: string[] = [];
  for (let offset = 0; offset < all.total; offset += 1) {
    const page = await auditLog(db, asQuery("maintainer", "u1", { limit: "1", offset: String(offset) }));
    assert.equal(page.total, all.total, "every page reports the same total");
    paged.push(...page.entries.map((e) => `${e.login} ${e.action} ${e.target}`));
  }
  assert.equal(paged.length, all.total, "paging one row at a time reads every counted row once");
  assert.equal(new Set(paged).size, paged.length, "no row is read twice across pages");
  const filtered = await auditLog(db, asQuery("maintainer", "u1", { action: "merge" }));
  assert.equal(filtered.total, filtered.entries.length, "an action filter's total is the number of rows it keeps");
  assert.equal(filtered.total, 2, "both merge rows on the tracked repo are counted");
});

test("a maintainer's filtered total for credential rows counts only their own, and an operator's counts all", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, [{ name: "app", visibility: "private" }]);
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "app", added_by: "op", added_at: T, pipeline: 1 }]));
  await addAudit(db, [
    { login: "u1", action: "mcp-token-create", target: "u1", at: T },
    { login: "u1", action: "runner-approve", target: "u1", at: T },
    { login: "u2", action: "mcp-token-create", target: "u2", at: T },
    { login: "op", action: "runner-revoke", target: "u2", at: T },
  ]);
  const own = await auditLog(db, asQuery("maintainer", "u1", { action: "mcp-token-create" }));
  assert.equal(own.total, 1, "a maintainer's filtered total counts their own token row only");
  assert.deepEqual(own.entries.map((e) => `${e.login} ${e.target}`), ["u1 u1"]);
  const others = await auditLog(db, asQuery("maintainer", "u1", { login: "u2" }));
  assert.equal(others.total, 0, "a maintainer's login filter on another login counts none of its rows");
  const operator = await auditLog(db, asQuery("operator", "u1", { action: "mcp-token-create" }));
  assert.equal(operator.total, 2, "an operator's filtered total counts every row of the action");
  assert.ok(own.total < operator.total, "the maintainer's total is narrower than the operator's");
});

// A maintainer who writes a tracked repo named `discord`: its rows name that repo, so only the operator-only rule hides a spend-cap row.
const asWriterOfDiscord = (query: Record<string, string>) => ({
  method: "GET", path: "", params: {}, query: new URLSearchParams(query), form: new URLSearchParams(), csrf: "", nonce: "",
  user: { login: "u1", role: "maintainer", canWrite: async (r: string) => r === "discord", canRead: async (r: string) => r === "discord" },
}) as never;

test("spend-cap audit rows are operator-only: a maintainer who writes a repo named discord sees none, an operator sees them", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, [{ name: "discord", visibility: "private" }]);
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "discord", added_by: "op", added_at: T, pipeline: 1 }]));
  await addAudit(db, [
    { login: "fred", action: "discord-spend-caps", target: "discord", at: T, details: { before: {}, after: { reviewsPerDay: 0 }, via: "mcp" } },
  ]);
  const maintainer = await auditLog(db, asWriterOfDiscord({}));
  assert.ok(maintainer.entries.every((e) => e.action !== "discord-spend-caps"), "a maintainer's log has no spend-cap row");
  await assert.rejects(auditLog(db, asWriterOfDiscord({ action: "discord-spend-caps" })), { status: 400 }, "a maintainer's filter on a spend-cap action is refused: the action is not offered to them");
  const operator = await auditLog(db, asQuery("operator", "fred", { action: "discord-spend-caps" }));
  assert.equal(operator.total, 1, "an operator's filtered total counts the spend-cap row");
  assert.equal(operator.entries[0]?.login, "fred");
});

test("repo-toolchain and ci-scripts-setting rows stay visible to a maintainer who writes the repo they name", async () => {
  // Decision: these rows name a repo, and its writers may read them (docs/operations.md, Repository settings).
  const db = await connectDb(":memory:");
  await putRepos(db, [{ name: "discord", visibility: "private" }]);
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "discord", added_by: "op", added_at: T, pipeline: 1 }]));
  await addAudit(db, [
    { login: "fred", action: "repo-toolchain", target: "discord", at: T, details: { toolchain: "node", was: "auto" } },
    { login: "fred", action: "ci-scripts-setting", target: "discord", at: T, details: { scripts: "test" } },
  ]);
  const seen = (await auditLog(db, asWriterOfDiscord({}))).entries.map((e) => e.action);
  assert.ok(seen.includes("repo-toolchain") && seen.includes("ci-scripts-setting"), "the writer sees both repo-setting rows");
});
