// Worker for test/thread-call.test.ts: holds its thread for `ms`, then answers with `ms`; or holds it until the test sets
// `gate`'s element, and answers with that.
import { serveCalls } from "../../src/thread-call.ts";

serveCalls<{ ms: number } | { gate: Int32Array }, number>((q) => {
  if ("gate" in q) {
    Atomics.wait(q.gate, 0, 0);
    return Atomics.load(q.gate, 0);
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, q.ms);
  return q.ms;
});
