// The cost of the restore of lapsed decisions (src/item/questions.ts restoreLapsedDecisions), the sweep's step that puts back the normal
// inbox of open decisions whose sole holder may no longer answer. The plan takes at most RESTORE_PER_SWEEP decisions, and the write reads
// and sets them in a fixed number of statements, so a hundred lapsed decisions cost what one does. On Postgres the round trips of the
// restore are also held to the job limit; on SQLite only the statements are measured (expectBudget).
import assert from "node:assert/strict";
import { test } from "node:test";
import { addLogin } from "../../src/access.ts";
import { queryDb } from "../../src/db/query-db.ts";
import { JOB_TRIPS_LIMIT } from "../../src/db/path-meter.ts";
import { setDecisionAssignee } from "../../src/item/autoassign.ts";
import type { Ask } from "../../src/item/contract.ts";
import { ask, RESTORE_PER_SWEEP, restoreLapsedDecisions } from "../../src/item/questions.ts";
import { T0, world } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

const AT = new Date(Date.parse(T0) + 60 * 60_000).toISOString();
const LATER = new Date(Date.parse(T0) + 2 * 60 * 60_000).toISOString();

const askSpec = (normal: string[]): Ask => ({
  kind: "cannot", text: "CI never started", recommendation: [], options: [], cause: { kind: "cannot", head: "h1", rule: "ci-silent" }, inbox: normal,
});

test("the restore of lapsed decisions costs the same at one decision as at a hundred, and moves at most RESTORE_PER_SWEEP", async () => {
  let trips = 0;
  await expectBudget("restore of lapsed decisions", async (k) => {
    const w = await (await world()).repo();
    const { db } = w;
    for (const login of ["ann", "lee", "mia"]) await addLogin(db, "root", login, "maintainer", null);
    const q = queryDb(db);
    for (const [login, permission] of [["ann", "write"], ["lee", "write"], ["mia", "maintain"]] as const) {
      await q.run(q.k.insertInto("main.repo_permissions").values({ login, repo: "app", permission, checked_at: new Date().toISOString() })
        .onConflict((oc) => oc.columns(["login", "repo"]).doUpdateSet({ permission })));
    }
    await setDecisionAssignee(db, "root", "app", "lee");
    // Legacy decisions (no normal inbox kept): the costly case, since the item's normal inbox is read when they go back.
    for (let i = 1; i <= k; i++) {
      const on = await ask(db, { repo: "app", number: i }, askSpec(["ann", "mia"]), AT);
      await q.run(q.k.updateTable("main.questions").set({ normal_inbox: null }).where("id", "=", on.id));
    }
    await q.run(q.k.updateTable("main.repo_permissions").set({ permission: "read" }).where("login", "=", "lee").where("repo", "=", "app"));
    return {
      db, file: w.file,
      run: async (on) => {
        const { value, stats } = await on.meter(() => asJob(on, () => restoreLapsedDecisions(on, LATER)));
        trips = stats.roundTrips;
        assert.equal(value.length, Math.min(k, RESTORE_PER_SWEEP), "the decisions up to the sweep's share go back to their normal inbox");
      },
      close: async () => w.close(),
    };
  }, { perUnit: 0 });
  // Round trips exist on Postgres only. Here the bound is checked where they are measured; on SQLite it is not.
  if (trips > 0) assert.ok(trips <= JOB_TRIPS_LIMIT, `${trips} round trips for the restore of ${RESTORE_PER_SWEEP} lapsed decisions`);
});
