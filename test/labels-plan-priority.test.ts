import assert from "node:assert/strict";
import { test } from "node:test";
import { SCHEME_ID } from "../src/itemhash.ts";
import { applyLabels } from "../src/labels/github.ts";
import { countPlan, planLabels } from "../src/labels/plan.ts";
import { T0, world } from "./world-db.ts";

test("the label plan counts priority work that the apply dry run would do", async (t) => {
  const w = await (await world()).repo();
  const { db } = w;
  t.after(() => db.close());
  await w.pr(1, { label: "bugfix" });
  await w.pr(2, { label: "bugfix" });
  await w.pr(3, { label: "bugfix" });
  await w.pr(4, { label: "bugfix" });
  await w.issue(5, { label: "bugfix", impact: "P2" });
  // Jev and Haiku disagree on 6 and 7, so their type stays unsettled; 8 has a type conflict and no rating.
  for (const number of [6, 7, 8]) await w.pr(number, { label: "bugfix" });
  for (const number of [6, 7]) {
    await db.prepare(`INSERT INTO classifications (repo, number, classifier, run_id, at, type_label, flags, probs) VALUES ('app', ?, 'haiku', 'r1', ?, 'feature', '[]', '{}')`).run(number, T0);
    await db.prepare(`UPDATE classifications SET probs = '{"top":0.5}' WHERE repo = 'app' AND number = ? AND classifier = 'jev'`).run(number);
  }
  await db.run(db.k.updateTable("items").set({ embed_hash: "current", class_hash: "class", class_scheme: SCHEME_ID }).where("repo", "=", "app"));
  for (const [number, labels] of [[1, ["bugfix"]], [2, ["performance"]], [3, ["bugfix"]], [4, ["bugfix", "High"]], [5, ["bugfix"]], [6, []], [7, []], [8, ["performance"]]] as const) {
    await db.run(db.k.updateTable("items").set({ labels: JSON.stringify(labels) }).where("repo", "=", "app").where("number", "=", number));
  }
  await db.run(db.k.insertInto("item_priority").values([1, 2, 3, 4, 6].map((number) => ({
    repo: "app", number, text_hash: number === 3 ? "previous" : "current", impact: "P2", score: 0, model: "jev", at: T0,
  }))));

  const dryRun = await applyLabels(db, w.gh.querier, "app", { runId: "r1", apply: false });
  const rows = await planLabels(db, "app", "r1");
  const byNumber = new Map(rows.map((row) => [row.number, row]));
  assert.equal(dryRun.planned, 3);
  assert.equal(countPlan(rows).toAdd, dryRun.planned);
  assert.deepEqual(byNumber.get(1)?.add, ["normal"]);
  assert.deepEqual(byNumber.get(2)?.add, ["normal"]);
  assert.match(byNumber.get(2)?.note ?? "", /performance/);
  // A priority label is added to an item with a type conflict and to one without a settled type, as apply does.
  assert.equal(byNumber.get(2)?.status, "add");
  assert.deepEqual(byNumber.get(6)?.add, ["normal"]);
  assert.equal(byNumber.get(6)?.status, "add");
  assert.equal(byNumber.get(6)?.settled, "");
  // Without a due priority label these stay unsettled and in conflict.
  assert.equal(byNumber.get(7)?.status, "unsettled");
  assert.equal(byNumber.get(8)?.status, "conflict");
  for (const number of [3, 4, 5]) assert.equal(byNumber.get(number)?.status, "already");
  assert.deepEqual(w.gh.writes, []);
});
