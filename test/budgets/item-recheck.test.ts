// The round-trip budget of a re-check a caller asks for a set of items it found itself (src/item/reduce.ts recheckItems): here a
// repo's CI setting changing hands, which re-plans every working, waiting and asking item of the repo (src/autoci/index.ts setCi); an
// author's deny on the Contributors page, which re-plans every PR of theirs only the automatic merge rule approved (src/whitelist.ts setOverride).
// The items go through the reducer's rounds, one facts load and one write for a round of them, as a keyed re-check's do.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { FACTS_CHUNK } from "../../src/data/item/facts-query.ts";
import { setCi } from "../../src/autoci/index.ts";
import { AUTO_RULE } from "../../src/item/contract.ts";
import { setOverride } from "../../src/whitelist.ts";
import { installFactsDeps, shadowFacts } from "../../src/item/facts.ts";
import { settled } from "../helpers/core-cost.ts";
import { coreOn } from "../helpers/core.ts";
import { asJob, expectBudget } from "./budget.ts";

// The budget counts one way's statements: the shadow check loads the facts both ways and is left off here.
shadowFacts(null);

afterEach(() => { installFactsDeps({}); });

test("a CI setting change re-plans a hundred working items for what it re-plans one", async () => {
  await expectBudget("ci setting re-plan", async (k) => {
    const w = await settled(k);
    let on = false;
    return {
      db: w.db, file: w.file,
      run: async (db) => {
        on = !on;
        assert.equal(await asJob(db, () => setCi(db, "op", "app", on ? "autocraft" : "off")), true, "the setting changed");
      },
    };
  }, { perUnit: 0, chunk: FACTS_CHUNK });
});

test("an author's deny re-plans a hundred of their PRs only the automatic merge rule approved for what it re-plans one", async () => {
  await expectBudget("author deny re-plan", async (k) => {
    const w = await settled(k);
    await coreOn(w.db);
    // Every PR is the same author's, approved by the automatic merge rule alone.
    await w.db.prepare("UPDATE items SET author = 'dev' WHERE repo = 'app'").run();
    await w.db.prepare("UPDATE item_state SET approved_by = ?, approved_via = 'auto' WHERE repo = 'app'").run(AUTO_RULE);
    return {
      db: w.db, file: w.file,
      run: async (db) => { await asJob(db, () => setOverride(db, "Dev", "deny", null, "op")); },
      check: async () => {
        const paused = await w.rows("SELECT number FROM item_state WHERE repo = 'app' AND wait_kind = 'paused' AND wait_ref = 'author:dev'");
        assert.equal(paused.length, k, "every PR of the author waits on the deny");
      },
    };
    // Each item's step writes its row and its history line (Postgres sends them with the COMMIT); the content check of the rule's
    // heads is stored once for all of them.
  }, { perUnit: 2, tripsPerUnit: 0, chunk: FACTS_CHUNK, slack: 1 });
});
