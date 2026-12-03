import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { dbReady, serveHealth } from "../src/health.ts";
import { testDatabase, testDb } from "./test-db.ts";

test("healthz answers while the process is up; readyz follows the database", async () => {
  const db = await testDb();
  const server = createServer(async (req, res) => {
    if (!await serveHealth(req, res, async () => await dbReady(db))) res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const p of ["/healthz", "/readyz"]) assert.equal((await fetch(base + p)).status, 200);
    assert.equal((await fetch(base + "/healthz", { method: "POST" })).status, 404);
    assert.equal((await fetch(base + "/other")).status, 404);
    await db.close();
    assert.equal((await fetch(base + "/healthz")).status, 200);
    const r = await fetch(base + "/readyz");
    assert.equal(r.status, 503);
    assert.equal(await r.text(), "not ready\n");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("the core check fails when no pass over every swept item ended within the hour, though sweeps ran", async () => {
  const { computeChecks } = await import("../src/health-checks.ts");
  const { saveSettings, SETTINGS } = await import("../src/data/control/index.ts");
  const { saveSweepMark } = await import("../src/data/jobs/index.ts");
  const t = await testDatabase("", "sqlite");
  try {
    const db = await t.open({ app: true });
    await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
    const now = Date.parse("2026-12-03T12:00:00Z");
    const ago = (min: number) => new Date(now - min * 60_000).toISOString();
    const core = async () => (await computeChecks(db, now)).find((c) => c.id === "core")!;
    const mark = { at: ago(5), checked: 20, corrected: [], violations: [] };

    await saveSweepMark(db, { ...mark, full: { since: ago(100), at: ago(90) }, resumeAfter: "app#3" });
    const old = await core();
    assert.equal(old.state, "fail");
    assert.match(old.text, /no full sweep since 10:30 UTC/);
    assert.doesNotMatch(old.text, /no sweep since/, "the sweeps themselves are recent");

    await saveSweepMark(db, { ...mark, full: { since: ago(40), at: ago(30) } });
    assert.equal((await core()).state, "ok", "a pass ended within the hour");
    await saveSweepMark(db, mark);
    assert.equal((await core()).state, "ok", "a mark from before passes were recorded");
  } finally {
    await t.close();
  }
});
