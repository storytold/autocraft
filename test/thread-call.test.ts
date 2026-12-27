import assert from "node:assert/strict";
import { test } from "node:test";
import { ThreadCall } from "../src/thread-call.ts";

test("a call past its timeout fails clearly, and the stopped worker never fails the calls of the worker that replaces it", async () => {
  // The timeout also covers the replacement worker's start, which can take several seconds on a busy CI node.
  const t = new ThreadCall<{ ms: number }, number>(new URL("./helpers/thread-worker.ts", import.meta.url), "test", undefined, { timeoutMs: 20_000 });
  try {
    await assert.rejects(t.call({ ms: 60_000 }), /test call got no reply within/);
    // The stuck worker exits while this call waits on its replacement.
    assert.equal(await t.call({ ms: 300 }), 300);
  } finally {
    await t.close();
  }
});

const worker = new URL("./helpers/thread-worker.ts", import.meta.url);

test('with timeFrom "start", a call\'s time counts from when it runs, not while it waits behind another call', async (ctx) => {
  // The test moves the timeout's clock and ends each call itself, so a slow worker start or a busy node changes nothing.
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  const t = new ThreadCall<{ gate: Int32Array }, number>(worker, "test", undefined, { timeoutMs: 2000, timeFrom: "start" });
  const held = () => new Int32Array(new SharedArrayBuffer(4));
  const release = (gate: Int32Array, answer: number) => {
    Atomics.store(gate, 0, answer);
    Atomics.notify(gate, 0);
  };
  try {
    const [first, second] = [held(), held()];
    const running = t.call({ gate: first });
    const queued = t.call({ gate: second });
    // Each call is on the worker for less than the timeout; the second waits for the first, and both together take more.
    ctx.mock.timers.tick(1500);
    release(first, 1);
    assert.equal(await running, 1);
    ctx.mock.timers.tick(1500);
    release(second, 2);
    assert.equal(await queued, 2);
  } finally {
    await t.close();
  }
});

test('with timeFrom "start", a call past its timeout fails alone, and the call queued behind it runs on the replacement worker', async () => {
  // As above: the timeout also covers the replacement worker's start.
  const t = new ThreadCall<{ ms: number }, number>(worker, "test", undefined, { timeoutMs: 20_000, timeFrom: "start" });
  try {
    assert.equal(await t.call({ ms: 0 }), 0);
    const stuck = t.call({ ms: 60_000 });
    const queued = t.call({ ms: 300 });
    await assert.rejects(stuck, /test call got no reply within/);
    assert.equal(await queued, 300);
  } finally {
    await t.close();
  }
});
