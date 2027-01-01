// Run with node scripts/loadtest/smoke-calls.mjs after the async credential setup (#390) lands.
// The local fake harness needs Node in the Task Runner sandbox (/usr/bin/node on Linux).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { MIX, Rig } from "./rig.mjs";

const dir = mkdtempSync(join(tmpdir(), "rig-smoke-"));
const rig = new Rig({ name: "calls", dir, users: 1, parallel: 1, timeFactor: 0 });
try {
  await rig.init();
  rig.startHelper(0);
  rig.startJobEmulator();
  const parent = await rig.enqueue({ ...MIX.find((k) => k.tier === "top"), keepSession: true }, { secs: 0 });
  assert.ok(await rig.waitDrained(45_000), "calls did not drain");
  const calls = [...rig.calls.values()];
  assert.equal(calls.length, 2);
  assert.equal(calls[0].id, parent);
  assert.ok(calls[1].followUp);
  const get = rig.db.prepare("SELECT state, parent_id FROM main.remote_calls WHERE id = ?");
  for (const c of calls) {
    const row = get.get(c.id);
    assert.equal(row.state, "done");
    assert.equal(row.parent_id, c.followUp ? parent : null);
    assert.deepEqual(rig.ledger.get(c.nonce)?.map((e) => e.ev), ["start", "answered"]);
  }
  console.log("Parent and follow-up completed with matching ledger events.");
} finally {
  if (rig.proxy) await rig.stop();
  else rig.ledgerServer?.close();
  rig.dashLog.end();
  await finished(rig.dashLog);
  rmSync(dir, { recursive: true, force: true });
}
