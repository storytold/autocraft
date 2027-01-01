// The Discord spend caps an operator sets (src/discord/spend-caps.ts, src/dash/api/discord.ts putSpendCaps): operators only, values the readers
// honour, and each change audited.
import assert from "node:assert/strict";
import { test } from "node:test";
import { putSpendCaps, getSpendCaps } from "../src/dash/api/discord.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import { listAuditPage } from "../src/data/control/index.ts";
import { connectDb } from "./helpers/raw-db.ts";

const as = (role: string, json?: unknown) => ({
  method: "PUT", path: "", params: {}, query: new URLSearchParams(), form: new URLSearchParams(), csrf: "", nonce: "", json,
  user: { login: "fred", role, canWrite: async () => true, canRead: async () => true },
}) as never;

const refusal = async (p: Promise<unknown>): Promise<number | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    return (e as { status?: number }).status ?? null;
  }
};

test("an operator sets the caps; the readers see them, and the change is audited with both values", async () => {
  const db = await connectDb(":memory:");
  const before = await getSpendCaps(db, as("operator"));
  assert.deepEqual(before, { issueDailyUsd: 2, signalDailyUsd: 1, reviewsPerDay: 20 });
  const after = await putSpendCaps(db, as("operator", { issueDailyUsd: 3.5, reviewsPerDay: 0 }), { via: "mcp" });
  assert.deepEqual(after, { issueDailyUsd: 3.5, signalDailyUsd: 1, reviewsPerDay: 0 });
  assert.deepEqual(await getSpendCaps(db, as("operator")), after);
  const rows = (await listAuditPage(db, { limit: 10, offset: 0 })).rows.filter((r) => r.action === "discord-spend-caps");
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]!.details, { before, after, via: "mcp" });
});

test("a cap already at the given value writes no audit row", async () => {
  const db = await connectDb(":memory:");
  await putSpendCaps(db, as("operator", { signalDailyUsd: 1 }));
  const rows = (await listAuditPage(db, { limit: 10, offset: 0 })).rows.filter((r) => r.action === "discord-spend-caps");
  assert.equal(rows.length, 0);
});

test("only operators set or read the caps", async () => {
  const db = await connectDb(":memory:");
  assert.equal(await refusal(putSpendCaps(db, as("maintainer", { issueDailyUsd: 9 }))), 403);
  assert.equal(await refusal(getSpendCaps(db, as("maintainer"))), 403);
  assert.deepEqual(await getSpendCaps(db, as("operator")), { issueDailyUsd: 2, signalDailyUsd: 1, reviewsPerDay: 20 });
});

test("a negative or non-numeric dollar cap, a reviews count out of range and an empty body are refused", async () => {
  const db = await connectDb(":memory:");
  assert.equal(await refusal(putSpendCaps(db, as("operator", { issueDailyUsd: -0.01 }))), 400);
  assert.equal(await refusal(putSpendCaps(db, as("operator", { signalDailyUsd: 1e9 }))), 400, "a dollar typo above the ceiling is refused");
  assert.equal(await refusal(putSpendCaps(db, as("operator", { signalDailyUsd: "1" }))), 400);
  assert.equal(await refusal(putSpendCaps(db, as("operator", { reviewsPerDay: 1.5 }))), 400);
  assert.equal(await refusal(putSpendCaps(db, as("operator", { reviewsPerDay: -1 }))), 400);
  assert.equal(await refusal(putSpendCaps(db, as("operator", { reviewsPerDay: 1001 }))), 400);
  assert.equal(await refusal(putSpendCaps(db, as("operator", {}))), 400);
  assert.deepEqual(await getSpendCaps(db, as("operator")), { issueDailyUsd: 2, signalDailyUsd: 1, reviewsPerDay: 20 });
});

test("the spend-cap routes are operator-only on the server, GET and PUT", async () => {
  const routes = apiRoutes({}).filter((r) => r.pattern === "/api/admin/discord/spend-caps");
  assert.deepEqual(routes.map((r) => r.method).sort(), ["GET", "PUT"]);
  assert.ok(routes.every((r) => r.operator === true));
});

test("two changes of one cap at the same time: each reads the value the other replaced, so the audit rows chain", async () => {
  const db = await connectDb(":memory:");
  await Promise.all([putSpendCaps(db, as("operator", { issueDailyUsd: 3 }), { via: "mcp" }), putSpendCaps(db, as("operator", { issueDailyUsd: 5 }))]);
  const rows = (await listAuditPage(db, { limit: 10, offset: 0 })).rows.filter((r) => r.action === "discord-spend-caps");
  assert.equal(rows.length, 2);
  const [first, second] = rows.map((r) => r.details as { before: { issueDailyUsd: number }; after: { issueDailyUsd: number } }).sort((a, b) => a.before.issueDailyUsd - b.before.issueDailyUsd);
  assert.equal(first!.before.issueDailyUsd, 2, "the first change read the default");
  assert.equal(second!.before.issueDailyUsd, first!.after.issueDailyUsd, "the second change read the value the first one set");
  assert.equal((await getSpendCaps(db, as("operator"))).issueDailyUsd, second!.after.issueDailyUsd, "the stored cap is the last change's");
});
