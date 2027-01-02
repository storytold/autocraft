// An operator's deny on the Contributors page pauses the PRs of that author that only the automatic merge rule approved (next.ts
// authorHold), over the real item core, guard and a merge car: such a PR stops at once and leaves its car, a person's approval of the
// same author goes on, and clearing the deny lets the paused PR go on as it was. Starting and ending the pause write nothing to GitHub.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { effectsOf, ensureItemRow, loadItemRow, openQuestionsFor, questionsOf, writeItemRow } from "../src/data/item/index.ts";
import { loadInboxItems } from "../src/data/views/core-items.ts";
import { guardLand, landingStopped, type Live } from "../src/github/guard.ts";
import { AUTO_RULE, type ItemKey } from "../src/item/contract.ts";
import { forgetFactsCaches, installFactsDeps } from "../src/item/facts.ts";
import { recheckItem, reduceItem } from "../src/item/reduce.ts";
import { view } from "../src/item/view.ts";
import { queueMergeCheckEffects } from "../src/merge/check.ts";
import { queueStatusEffects } from "../src/prstatus/write.ts";
import { forgetTold } from "../src/merge/train/pass.ts";
import { queuedCandsOf } from "../src/runner/core-route.ts";
import type { QueuedRouteCand } from "../src/data/task/index.ts";
import type { Task } from "../src/task/contract.ts";
import { setOverride } from "../src/whitelist.ts";
import { carWorld, headOf, PASS_AT } from "./helpers/train-world.ts";
import { setup } from "./helpers/queue-world.ts";
import { REGULAR_ID, T0, type World } from "./world-db.ts";

afterEach(() => { installFactsDeps({}); forgetFactsCaches(); forgetTold(); });

const PR: ItemKey = { repo: "app", number: 1 };
const OTHER: ItemKey = { repo: "app", number: 2 };
const HEAD = headOf(1);
const at = (min: number): string => new Date(PASS_AT.getTime() + min * 60_000).toISOString();
const row = async (w: World, k: ItemKey = PR) => (await loadItemRow(w.db, k))!;
const open = (head: string): Live => async () => ({ state: "OPEN", head, draft: false, mergeable: "MERGEABLE" });
const authorPaused = (r: Awaited<ReturnType<typeof row>>): boolean => r.state === "waiting" && r.wait?.kind === "paused" && r.wait.detail.by === "author";
/** The kinds of effect the item core makes for itself: waking the merge pass, which writes nothing on the contributor's PR. */
const INTERNAL = new Set(["leave-merge", "request-merge"]);
const kindsOf = async (w: World, k: ItemKey, since: number): Promise<string[]> => (await effectsOf(w.db, k)).slice(since).map((e) => e.effect.kind);

/** PRs 1 and 2 of author "regular" in a car whose CI runs: the automatic merge rule approved PR 1, a maintainer PR 2. */
async function ruleCar(): Promise<World> {
  const w = await carWorld(2);
  forgetFactsCaches();
  installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
  await w.db.prepare("UPDATE item_state SET approved_by = ?, approved_via = 'auto', started_by = ?, started_at = ? WHERE number = 1").run(AUTO_RULE, AUTO_RULE, T0);
  await w.db.prepare("UPDATE tracked_repos SET fix_on = 1, merge_on = 1 WHERE name = 'app'").run();
  const result = JSON.stringify({ change: { publicApi: false, defaultChange: false, feature: false } });
  await w.db.prepare("UPDATE tasks SET result = ? WHERE number = 1").run(result);
  await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, result, created_at, ended_at)
    VALUES ('app', 1, 'review', 'pre-merge', 0, '{}', ?, 'done', 'replied', ?, ?, ?)`).run(HEAD, result, T0, T0);
  await recheckItem(w.db, PR, at(0), "recheck");
  assert.equal((await row(w)).mergeQueued?.head, HEAD, "the rule's PR is queued at its green head");
  assert.equal((await row(w, OTHER)).mergeQueued?.head, headOf(2));
  return w;
}

test("a rule-approved PR stops at its author's deny, in any letter case, and goes on as it was once the deny is cleared", async () => {
  const w = await ruleCar();
  const before = await row(w);
  await setOverride(w.db, "REGULAR", "deny", "private reason", "op");
  const paused = await row(w);
  assert.ok(authorPaused(paused), JSON.stringify(paused.wait));
  assert.equal(paused.mergeQueued, null, "it is out of the merge queue");
  assert.deepEqual([paused.approved?.login, paused.parts], [AUTO_RULE, before.parts], "its approval and parts are kept");
  // Nothing new starts for it, whatever wakes it.
  await recheckItem(w.db, PR, at(1), "recheck");
  assert.ok(authorPaused(await row(w)));
  assert.equal((await row(w)).mergeQueued, null);

  // The same author's PR a person approved goes on.
  assert.equal((await row(w, OTHER)).mergeQueued?.head, headOf(2));
  assert.ok(!("refused" in await guardLand(w.db, "app", [{ number: 2, head: headOf(2) }], open(headOf(2)))), "a person's approval of the same author lands");

  await setOverride(w.db, "regular", "allow", null, "op", REGULAR_ID);
  const back = await row(w);
  assert.ok(!authorPaused(back), JSON.stringify(back.wait));
  assert.deepEqual([back.mergeQueued?.head, back.approved?.login, back.parts], [HEAD, AUTO_RULE, before.parts], "it is queued again at the same head, with its approval and parts");
  await w.db.close();
});

test("a person's merge approval of a paused PR makes it theirs, and it goes on while the deny stands", async () => {
  const w = await ruleCar();
  await setOverride(w.db, "regular", "deny", null, "op");
  assert.ok(authorPaused(await row(w)));
  await reduceItem(w.db, { item: PR, at: at(1), key: "comment:1", kind: "command", by: { login: "maint", at: at(1), via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" });
  const theirs = await row(w);
  assert.ok(!authorPaused(theirs), JSON.stringify(theirs.wait));
  assert.equal(theirs.approved?.login, "maint");
  // The person's approval goes on the way any merge approval does: here its review, on their runner, comes first.
  assert.deepEqual([theirs.state, theirs.wait?.kind, theirs.wait?.ref], ["waiting", "runner", "login:maint"]);
  await w.db.close();
});

test("a PR in a car is not landed once its author is denied, also when the deny comes after the grant", async () => {
  const w = await ruleCar();
  const granted = await guardLand(w.db, "app", [{ number: 1, head: HEAD }, { number: 2, head: headOf(2) }], async (_r, n) => ({ state: "OPEN", head: headOf(n), draft: false, mergeable: "MERGEABLE" }));
  assert.ok(!("refused" in granted), JSON.stringify(granted));
  // The deny is stored before the item core hears of it: the landing reads it itself.
  await w.db.prepare("INSERT INTO whitelist_overrides (login, status, by, at) VALUES ('Regular', 'deny', 'op', ?) ON CONFLICT (login) DO UPDATE SET status = 'deny'").run(T0);
  const late = await landingStopped(w.db, granted as Exclude<typeof granted, { refused: string }>);
  assert.equal(late && "number" in late ? late.number : null, 1, JSON.stringify(late));
  assert.doesNotMatch(late!.refused, /deny|denied|paused|override/i, "the refusal names neither the deny nor the pause");
  const refused = await guardLand(w.db, "app", [{ number: 1, head: HEAD }], open(HEAD));
  assert.ok("refused" in refused && refused.number === 1);
  assert.ok(!("refused" in await guardLand(w.db, "app", [{ number: 2, head: headOf(2) }], open(headOf(2)))), "the person's approval still lands");
  await w.db.close();
});

test("starting and ending the pause queue no GitHub write: no comment, status comment, merge check or assignment", async () => {
  const w = await ruleCar();
  // What the item shows before the pause is posted: the passes then find nothing new to write for it.
  await queueStatusEffects(w.db, at(0));
  await queueMergeCheckEffects(w.db, at(0));
  for (const { effect: e } of await effectsOf(w.db, PR)) {
    if (e.kind === "merge-check") await w.db.prepare("INSERT INTO merge_checks (repo, number, head, check_id, status, text, final, updated_at) VALUES ('app', 1, ?, 'C1', ?, ?, 0, ?)").run(e.head, e.status, e.text, at(0));
  }
  await w.db.prepare("UPDATE effects SET state = 'done'").run();
  const posted = await w.rows("SELECT head, status, text FROM merge_checks WHERE number = 1");
  assert.equal(posted.length, 1, "the merge check is posted");
  const shown = (await effectsOf(w.db, PR)).length;
  await setOverride(w.db, "regular", "deny", null, "op");
  await queueStatusEffects(w.db, at(1));
  await queueMergeCheckEffects(w.db, at(1));
  const during = await kindsOf(w, PR, shown);
  assert.ok(during.every((k) => INTERNAL.has(k)), `the pause queues no GitHub write: ${during.join(", ")}`);
  const v = (await view(w.db, PR))!;
  assert.equal(v.authorPaused, true);
  assert.doesNotMatch(v.public, /author|deny|denied|paused/i, "the public form is the plain waiting one");
  assert.match(v.line, /paused for this author/, "operators and maintainers read why");
  assert.ok(!v.history.some((h) => /override|deny|paused/i.test(h.line)), `the history names neither: ${v.history.map((h) => h.line).join(" | ")}`);

  const paused = (await effectsOf(w.db, PR)).length;
  await setOverride(w.db, "regular", "allow", null, "op", REGULAR_ID);
  await queueStatusEffects(w.db, at(2));
  await queueMergeCheckEffects(w.db, at(2));
  const after = await kindsOf(w, PR, paused);
  assert.ok(after.every((k) => INTERNAL.has(k)), `the pause's end queues no GitHub write: ${after.join(", ")}`);
  assert.deepEqual(await w.rows("SELECT head, status, text FROM merge_checks WHERE number = 1"), posted, "the merge check stays as posted");
  await w.db.close();
});

test("a paused PR's open question stays, off the maintainers' lists, and asks again once the deny ends", async () => {
  const w = await setup(1);
  forgetFactsCaches();
  // The rule leaves this head to a person: the PR asks.
  installFactsDeps({ sensitive: async () => ({ reasons: ["changes the README"], mergeBase: "b".repeat(40) }), readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
  await recheckItem(w.db, PR, at(0), "recheck");
  assert.equal((await row(w)).state, "asking");
  const [q] = (await questionsOf(w.db, PR)).filter((x) => x.state === "open");
  assert.ok(q, "the rule's PR asks");
  // The maintainer it reaches (this world lists none on its own).
  const who = "maint";
  await w.db.prepare("UPDATE questions SET inbox = ? WHERE id = ?").run(JSON.stringify([who]), q.id);
  assert.deepEqual((await openQuestionsFor(w.db, who)).map((x) => x.id), [q.id]);

  const asked = (await effectsOf(w.db, PR)).length;
  await setOverride(w.db, "regular", "deny", null, "op");
  assert.ok(authorPaused(await row(w)));
  assert.deepEqual((await questionsOf(w.db, PR)).filter((x) => x.state === "open").map((x) => x.id), [q.id], "the question stays open");
  assert.deepEqual(await openQuestionsFor(w.db, who), [], "it leaves the inbox");
  assert.deepEqual(await loadInboxItems(w.db, ["app"], who, 10), []);

  await setOverride(w.db, "regular", null, null, "op");
  assert.equal((await row(w)).state, "asking", "its cause still holds");
  assert.deepEqual((await questionsOf(w.db, PR)).filter((x) => x.state === "open").map((x) => x.id), [q.id], "the same question, kept");
  assert.deepEqual((await openQuestionsFor(w.db, who)).map((x) => x.id), [q.id], "and back in the inbox");
  const told = await kindsOf(w, PR, asked);
  assert.ok(told.every((k) => INTERNAL.has(k)), `nobody is told of the pause or of the question again: ${told.join(", ")}`);
  await w.db.close();
});

test("a rule-approved PR a person put on hold stays on hold through a deny and its end", async () => {
  const w = await setup(1);
  forgetFactsCaches();
  installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
  const r = await row(w);
  await writeItemRow(w.db, { ...r, state: "parked", wait: null, mergeQueued: null, parked: { kind: "hold", by: "maint", at: T0 } }, r.version);
  await setOverride(w.db, "regular", "deny", null, "op");
  await setOverride(w.db, "regular", null, null, "op");
  const held = await row(w);
  assert.deepEqual([held.state, held.parked?.by], ["parked", "maint"]);
  await w.db.close();
});

test("no runner takes the automatic review of a PR that waits on its author's deny; one a person asked for runs", async () => {
  const w = await setup(1);
  const base = await ensureItemRow(w.db, PR, "pr", T0);
  const task = (requestedBy: Task["requestedBy"]): Task => ({
    id: requestedBy ? 2 : 1, item: PR, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy, headAtStart: HEAD, state: "queued", outcome: null, result: null,
    pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
  });
  const routeRow = { item: PR, kind: base.kind, state: "waiting" as const, goal: "review" as const, weight: 2, approved: null, started: { login: AUTO_RULE, at: T0, via: "auto" as const }, redMain: null, wait: { kind: "paused" as const, ref: "author:regular" } };
  const cands: QueuedRouteCand[] = [task(null), task({ login: "maint", at: T0, via: "github" })].map((t) => ({ task: t, row: routeRow, sched: { rank: null, kept: false } }));
  const tracked = new Map([["app", { enabled: true, on: true, fix: true, merge: true }]]);
  assert.deepEqual(queuedCandsOf(cands, T0, tracked, true, new Set()).map((c) => c.task.id), [2]);
  await w.db.close();
});
