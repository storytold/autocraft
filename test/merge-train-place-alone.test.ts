// One case per outcome of placeHolds (src/item/riding.ts) that ends the place of an approved version, on the only PR that leaves its car:
// the whole train takes it out of that car. Every case of the table is in test/merge-train-place.test.ts.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { CASES, forget, leavers, PHASES } from "./helpers/place-table.ts";

afterEach(forget);

for (const c of CASES.filter((x) => x.flow)) {
  test(`${c.name}: the approved version leaves a car that has not started, and a green one, which does not land`, async () => {
    for (const phase of ["a car whose CI has not started", "the landing of a green car"]) {
      const { w, kept, events } = await PHASES[phase]!([c]);
      assert.deepEqual([kept, leavers(events)], [false, [2]], phase);
      await w.db.close();
    }
  });
}
