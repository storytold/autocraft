// A repo's decision assignee (src/item/autoassign.ts) on a real database: a new decision lands with the configured person alone, clearing
// it restores the normal assignment, a person who may not answer is refused at set time, a person who loses that access falls back to the
// normal assignment with a record, decisions already open do not move (except an open one shown to a lapsed assignee alone, which goes
// back to its normal inbox, audited), and each change and each auto-assignment is audited.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { addLogin } from "../src/access.ts";
import { auditLog } from "../src/dash/api/admin.ts";
import { listAudit } from "../src/data/control/index.ts";
import { openDecisionsOf, openQuestionsFor, loadQuestion } from "../src/data/item/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import { AUTO_ASSIGN_RESTORED_AUDIT, decisionAssigneeOf, decisionAssigneesOf, lapsedAssigneesOf, setDecisionAssignee } from "../src/item/autoassign.ts";
import type { Ask } from "../src/item/contract.ts";
import { answer, applyLapsedRestores, ask, inboxOf, planLapsedRestores, RESTORE_PER_SWEEP, restoreLapsedDecisions, withdraw } from "../src/item/questions.ts";
import { reassignDecision } from "../src/item/reassign.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

const ITEM = { repo: "app", number: 1 };
const AT = new Date(Date.parse(T0) + 60 * 60_000).toISOString();
const LATER = new Date(Date.parse(T0) + 2 * 60 * 60_000).toISOString();
const EVEN_LATER = new Date(Date.parse(T0) + 3 * 60 * 60_000).toISOString();

/** The same people as the reassignment tests: maintainers who write (ann, lee, mia), one who only reads (kim), viewers (ren, pat). */
async function people(w: World): Promise<void> {
  const roles: [string, "operator" | "maintainer" | "viewer"][] = [["ann", "maintainer"], ["lee", "maintainer"], ["mia", "maintainer"], ["kim", "maintainer"], ["ren", "viewer"], ["pat", "viewer"]];
  for (const [login, role] of roles) await addLogin(w.db, "root", login, role, null);
  await setPermission(w, { ann: "write", lee: "write", mia: "maintain", kim: "read", ren: "write", pat: "write" });
}

/** Sets each login's repository permission on `app` (what GitHub says of it). */
async function setPermission(w: World, perms: Record<string, string>): Promise<void> {
  const q = queryDb(w.db);
  for (const [login, permission] of Object.entries(perms)) {
    await q.run(q.k.insertInto("main.repo_permissions").values({ login, repo: "app", permission, checked_at: AT })
      .onConflict((oc) => oc.columns(["login", "repo"]).doUpdateSet({ permission })));
  }
}

/** A new decision on app#1 as the reducer asks it, normally shown to `normal`. */
const askSpec = (normal: string[]): Ask => ({
  kind: "cannot", text: "CI never started", recommendation: [], options: [], cause: { kind: "cannot", head: "h1", rule: "ci-silent" }, inbox: normal,
});

test("a repo's decision assignee takes every new decision alone, and clearing it restores the normal assignment", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  assert.equal(await decisionAssigneeOf(w.db, "app"), null, "off by default");

  // Before the setting, a new decision goes to its normal assignee.
  const before = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann"]), AT));
  assert.deepEqual(before.inbox, ["ann"]);

  assert.equal(await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee")), true);
  assert.equal(await decisionAssigneeOf(w.db, "app"), "lee");

  // The decision on app#1 is already open, so the setting leaves it where it is; the next one is on another item.
  assert.deepEqual((await openDecisionsOf(w.db, "app")).find((d) => d.id === before.id)?.inbox, ["ann"], "a decision already open does not move");
  const other = { repo: "app", number: 2 };
  const on = await w.db.write(() => ask(w.db, other, askSpec(["ann", "mia"]), LATER));
  assert.deepEqual(on.inbox, ["lee"], "the new decision lands with the configured person alone");
  assert.deepEqual((await openQuestionsFor(w.db, "lee")).map((x) => x.id), [on.id]);
  assert.deepEqual((await openQuestionsFor(w.db, "ann")).map((x) => x.id), [before.id], "the normal assignee no longer gets the new one");

  const [row] = await listAudit(w.db, { actions: ["decision-autoassign"] });
  assert.equal(row?.target, "app#2");
  assert.equal(row?.login, "decision assignee", "the actor is the setting, not the automatic merge rule");
  assert.deepEqual(row?.details, { item: "app#2", question: on.id, to: "lee", normal: ["ann", "mia"] }, "why it landed with lee, and who it would have gone to");

  // Cleared: the normal assignment again, with no auto-assignment recorded.
  assert.equal(await w.db.write(() => setDecisionAssignee(w.db, "root", "app", null)), true);
  assert.equal(await decisionAssigneeOf(w.db, "app"), null);
  const third = await w.db.write(() => ask(w.db, { repo: "app", number: 3 }, askSpec(["ann"]), EVEN_LATER));
  assert.deepEqual(third.inbox, ["ann"]);
  assert.equal((await listAudit(w.db, { actions: ["decision-autoassign"] })).length, 1, "no auto-assignment once cleared");
});

test("a decision assignee must pass the reassignment test when it is set, and is refused otherwise with nothing changed", async () => {
  const w = (current = await (await world()).repo());
  await people(w);

  await assert.rejects(w.db.write(() => setDecisionAssignee(w.db, "root", "app", "pat")), /pat may not answer for app/, "a viewer is refused");
  await assert.rejects(w.db.write(() => setDecisionAssignee(w.db, "root", "app", "kim")), /kim may not answer for app/, "someone who cannot write is refused");
  await assert.rejects(w.db.write(() => setDecisionAssignee(w.db, "root", "app", "nobody")), /nobody may not answer for app/, "someone who is not on the access list is refused");
  assert.equal(await decisionAssigneeOf(w.db, "app"), null, "refusals change nothing");
  assert.equal((await listAudit(w.db, { actions: ["decision-assignee"] })).length, 0, "and audit nothing");

  // Spelled as the access list has it; setting it again is a no-op that says so.
  assert.equal(await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "LEE")), true);
  assert.equal(await decisionAssigneeOf(w.db, "app"), "lee");
  assert.equal(await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee")), false, "the same person again changes nothing");
});

test("a decision assignee who loses the access to answer falls back to the normal assignment, and the fallback is recorded", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));

  // lee's write access is taken away: a new decision must not queue to them.
  await setPermission(w, { lee: "read" });
  const fell = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann"]), LATER));
  assert.deepEqual(fell.inbox, ["ann"], "the normal assignment, not a person who cannot answer");
  assert.deepEqual((await loadQuestion(w.db, fell.id))?.inbox, ["ann"]);

  const [lapsed] = await listAudit(w.db, { actions: ["decision-autoassign-lapsed"] });
  assert.deepEqual(lapsed?.details, { item: "app#1", question: fell.id, configured: "lee", normal: ["ann"] }, "the record says who was configured and why it fell back");
  assert.equal((await listAudit(w.db, { actions: ["decision-autoassign"] })).length, 0, "and no auto-assignment is recorded");

  // Still the setting: lee's access returns and the next decision goes to them again.
  await setPermission(w, { lee: "write" });
  const back = await w.db.write(() => ask(w.db, { repo: "app", number: 2 }, askSpec(["ann"]), EVEN_LATER));
  assert.deepEqual(back.inbox, ["lee"]);
});

test("the setting is audited with who set it and what it was", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "mia"));
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", null));

  const rows = await listAudit(w.db, { actions: ["decision-assignee"] });
  assert.deepEqual(rows.map((r) => r.details).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), [{ to: "mia", was: null }, { to: null, was: "mia" }], "the set, then the clear, each with what it was");
  assert.ok(rows.every((r) => r.login === "root" && r.target === "app"));
});

test("the MCP tool sets and clears the decision assignee through the dashboard's handler, and says what it did", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  const env: McpEnv = {
    db: w.db, baseUrl: null, credential: "runner", canAnswer: true, expensive: () => 0, commandItems: () => 0,
    user: async () => ({ login: "ann", role: "maintainer", canWrite: async () => true, canRead: async () => true }) as never,
  };
  const call = async (args: object) => {
    const r = await handleMcp(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set_decision_assignee", arguments: args } }) as { result: { isError?: boolean; content: { text: string }[] } };
    return { isError: r.result.isError === true, text: r.result.content[0]!.text };
  };

  const set = await call({ repo: "app", login: "lee" });
  assert.equal(set.isError, false, set.text);
  assert.match(set.text, /go to lee alone/);
  assert.equal(await decisionAssigneeOf(w.db, "app"), "lee");

  const refused = await call({ repo: "app", login: "pat" });
  assert.equal(refused.isError, true, "a viewer cannot be set");
  assert.match(refused.text, /pat may not answer for app/);
  assert.equal(await decisionAssigneeOf(w.db, "app"), "lee", "a refusal changes nothing");

  const cleared = await call({ repo: "app" });
  assert.equal(cleared.isError, false, cleared.text);
  assert.match(cleared.text, /normal assignees/);
  assert.equal(await decisionAssigneeOf(w.db, "app"), null);
});

test("an open decision asked again keeps the inbox it had, whatever the setting says now", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  const open = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann"]), AT));
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  // As the reducer replaces it (pushedAgain): the open one is withdrawn and asked again with the inbox it had.
  await w.db.write(() => withdraw(w.db, open, "asked again", LATER));
  const again = await w.db.write(() => ask(w.db, ITEM, { ...askSpec(["ann"]), inbox: open.inbox, keepInbox: true }, LATER));
  assert.deepEqual(again.inbox, open.inbox, "the setting does not move a decision that is open");
  assert.equal((await listAudit(w.db, { actions: ["decision-autoassign"] })).length, 0, "and no auto-assignment is recorded for it");
});

test("a decision assignee who may no longer answer is reported as lapsed", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  const assignees = await decisionAssigneesOf(w.db);
  assert.equal((await lapsedAssigneesOf(w.db, assignees)).has("app"), false);
  await setPermission(w, { lee: "read" });
  assert.equal((await lapsedAssigneesOf(w.db, assignees)).has("app"), true);
});

test("an open decision its sole assignee may no longer answer goes back to the normal inbox, audited, and can be answered", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  // Opened before the setting: not routed, so a later lapse leaves it alone.
  const unrouted = await w.db.write(() => ask(w.db, { repo: "app", number: 3 }, askSpec(["ann"]), AT));
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  const on = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann", "mia"]), LATER));
  assert.deepEqual(on.inbox, ["lee"]);
  assert.deepEqual(on.normalInbox, ["ann", "mia"], "the normal inbox it would have had is kept with it");
  const kept = await w.db.write(() => ask(w.db, { repo: "app", number: 2 }, askSpec(["ann"]), LATER));

  // While lee may answer, nothing moves.
  assert.deepEqual(await w.db.write(() => restoreLapsedDecisions(w.db, EVEN_LATER)), [], "an eligible assignee's decisions are unchanged");
  assert.deepEqual((await loadQuestion(w.db, on.id))?.inbox, ["lee"]);

  await setPermission(w, { lee: "read" });
  const moved = await w.db.write(() => restoreLapsedDecisions(w.db, EVEN_LATER));
  assert.deepEqual(moved.map((m) => [m.question, m.to]), [[on.id, ["ann", "mia"]], [kept.id, ["ann"]]], "each decision lapsed with lee goes back to its normal inbox");
  assert.deepEqual((await loadQuestion(w.db, on.id))?.inbox, ["ann", "mia"]);
  assert.deepEqual((await openQuestionsFor(w.db, "ann")).map((x) => x.id).sort(), [unrouted.id, on.id, kept.id].sort(), "the normal recipients see it");
  assert.deepEqual((await openQuestionsFor(w.db, "mia")).map((x) => x.id), [on.id]);
  assert.deepEqual((await openQuestionsFor(w.db, "lee")).map((x) => x.id), [], "the lapsed person no longer does");
  assert.deepEqual((await loadQuestion(w.db, unrouted.id))?.inbox, ["ann"], "a decision the setting never routed is left as it was");

  const rows = await listAudit(w.db, { actions: ["decision-autoassign-restored"] });
  assert.equal(rows.length, 2);
  const row = rows.find((r) => r.target === "app#1");
  assert.equal(row?.login, "decision assignee", "the actor is the setting, as for the other auto-assignment records");
  assert.deepEqual(row?.details, { item: "app#1", question: on.id, configured: "lee", to: ["ann", "mia"] }, "who it was with, and where it went back to");

  // Answerable by the people it now shows to; a second pass finds nothing left to move.
  const answered = await w.db.write(() => answer(w.db, on.id, { login: "ann", at: EVEN_LATER, via: "dashboard" }, "yes", []));
  assert.equal(answered?.state, "answered");
  assert.deepEqual(await w.db.write(() => restoreLapsedDecisions(w.db, EVEN_LATER)), []);
});

test("a restored decision whose row predates the stored normal inbox gets the item's normal inbox worked out when it is restored", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  const legacy = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann"]), AT));
  const q = queryDb(w.db);
  await q.run(q.k.updateTable("main.questions").set({ normal_inbox: null }).where("id", "=", legacy.id));
  assert.equal((await loadQuestion(w.db, legacy.id))?.normalInbox, undefined, "stored before the normal inbox was kept");

  await setPermission(w, { lee: "read" });
  const [moved] = await w.db.write(() => restoreLapsedDecisions(w.db, LATER));
  assert.deepEqual(moved?.to, await inboxOf(w.db, ITEM), "the item's normal inbox, worked out now");
  assert.deepEqual((await loadQuestion(w.db, legacy.id))?.inbox, moved?.to);
});

test("a decision a maintainer reassigned is not moved back when its assignee lapses", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  const open = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann"]), AT));
  const by = { login: "root", role: "operator", canWrite: async () => true };
  const moved = await w.db.write(() => reassignDecision(w.db, { item: ITEM, questionId: open.id, to: "mia", by, at: LATER }));
  assert.equal(moved.ok, true, moved.line);

  await setPermission(w, { lee: "read" });
  assert.deepEqual(await w.db.write(() => restoreLapsedDecisions(w.db, EVEN_LATER)), [], "it is with mia now, so it stays there");
  assert.deepEqual((await loadQuestion(w.db, open.id))?.inbox, ["mia"]);
});

test("an ask that keeps an open decision keeps its normal inbox too", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  const again = await w.db.write(() => ask(w.db, ITEM, { ...askSpec(["ann"]), inbox: ["lee"], keepInbox: true, normalInbox: ["ann", "mia"] }, AT));
  assert.deepEqual(again.inbox, ["lee"]);
  assert.deepEqual(again.normalInbox, ["ann", "mia"]);
});

test("a decision shown to its assignee alone goes back to its normal inbox when that assignee lapses, even after the setting moved to someone else", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  const on = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann", "mia"]), AT));
  assert.deepEqual(on.inbox, ["lee"]);

  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "mia"));
  await setPermission(w, { lee: "read" });
  const moved = await w.db.write(() => restoreLapsedDecisions(w.db, LATER));
  assert.deepEqual(moved.map((m) => [m.question, m.to]), [[on.id, ["ann", "mia"]]], "lee, who it was opened with, has lapsed: the setting names mia now");
  assert.deepEqual((await loadQuestion(w.db, on.id))?.inbox, ["ann", "mia"]);
});

test("a decision shown to its assignee alone goes back to its normal inbox when that assignee lapses after the setting was cleared", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  const on = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann", "mia"]), AT));
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", null));
  await setPermission(w, { lee: "read" });
  const moved = await w.db.write(() => restoreLapsedDecisions(w.db, LATER));
  assert.deepEqual(moved.map((m) => [m.question, m.to]), [[on.id, ["ann", "mia"]]], "the setting is cleared, yet the decision is not stranded with lee");
});

test("a decision a maintainer reassigned is not restored later, even once the setting names someone else", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  const open = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann", "mia"]), AT));
  const by = { login: "root", role: "operator", canWrite: async () => true };
  const moved = await w.db.write(() => reassignDecision(w.db, { item: ITEM, questionId: open.id, to: "mia", by, at: LATER }));
  assert.equal(moved.ok, true, moved.line);
  assert.equal((await loadQuestion(w.db, open.id))?.normalInbox, undefined, "the reassignment clears the normal inbox kept for the setting");

  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "ann"));
  await setPermission(w, { mia: "read" });
  assert.deepEqual(await w.db.write(() => restoreLapsedDecisions(w.db, EVEN_LATER)), [], "it is with mia, who lapsed, but it is not put back");
  assert.deepEqual((await loadQuestion(w.db, open.id))?.inbox, ["mia"]);
});

test("a sweep moves back at most RESTORE_PER_SWEEP decisions, and the next sweep moves the rest", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  const total = RESTORE_PER_SWEEP + 2;
  for (let n = 1; n <= total; n++) await w.db.write(() => ask(w.db, { repo: "app", number: n }, askSpec(["ann", "mia"]), AT));
  await setPermission(w, { lee: "read" });

  const first = await w.db.write(() => restoreLapsedDecisions(w.db, LATER));
  const second = await w.db.write(() => restoreLapsedDecisions(w.db, EVEN_LATER));
  assert.ok(first.length <= RESTORE_PER_SWEEP, "one sweep is bounded");
  assert.ok(second.length > 0, "the rest wait for the next sweep, not dropped");
  assert.equal(first.length + second.length, total, "every decision is moved back once");
});

test("the restore is audited under an action the audit log lists, so an operator can filter on it", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  await w.db.write(() => ask(w.db, ITEM, askSpec(["ann", "mia"]), AT));
  await setPermission(w, { lee: "read" });
  await w.db.write(() => restoreLapsedDecisions(w.db, LATER));

  const page = await auditLog(w.db, { user: { role: "operator", login: "root" }, query: new URLSearchParams(`action=${AUTO_ASSIGN_RESTORED_AUDIT}`) } as never);
  assert.ok(page.actions.includes(AUTO_ASSIGN_RESTORED_AUDIT), "the action is listed");
  assert.deepEqual(page.entries.map((e) => [e.action, e.target]), [[AUTO_ASSIGN_RESTORED_AUDIT, "app#1"]]);
});

// The restore reads what to move (planLapsedRestores), then writes (applyLapsedRestores). These run the change between the two,
// in a fixed order, so each interleaving is the same on every run.

test("a decision reassigned away and back between the read and the write is not put back to the normal inbox it had then", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  const on = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann", "mia"]), AT));
  await setPermission(w, { lee: "read" });
  const plan = await planLapsedRestores(w.db);
  assert.deepEqual(plan.map((p) => p.q.id), [on.id], "read while lee has lapsed: the decision is to go back");

  // A maintainer moves it to mia, then back to lee, who may answer again: the same inbox, but no longer the one that was read.
  const by = { login: "root", role: "operator", canWrite: async () => true };
  await setPermission(w, { lee: "write" });
  assert.equal((await w.db.write(() => reassignDecision(w.db, { item: ITEM, questionId: on.id, to: "mia", by, at: LATER }))).ok, true);
  assert.equal((await w.db.write(() => reassignDecision(w.db, { item: ITEM, questionId: on.id, to: "lee", by, at: LATER }))).ok, true);
  assert.deepEqual((await loadQuestion(w.db, on.id))?.inbox, ["lee"]);

  assert.deepEqual(await w.db.write(() => applyLapsedRestores(w.db, plan, EVEN_LATER)), [], "the read is stale: nothing is moved");
  assert.deepEqual((await loadQuestion(w.db, on.id))?.inbox, ["lee"], "the maintainer's assignment stands");
});

test("a decision re-asked between the read and the write is not moved; its copy is moved by a later sweep", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  const on = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann", "mia"]), AT));
  const other = await w.db.write(() => ask(w.db, { repo: "app", number: 2 }, askSpec(["ann", "mia"]), AT));
  await setPermission(w, { lee: "read" });
  const plan = await planLapsedRestores(w.db);
  assert.deepEqual(plan.map((p) => p.q.id), [on.id, other.id]);

  // As the reducer replaces it (pushedAgain): withdrawn, and asked again with the inbox and normal inbox it had.
  await w.db.write(() => withdraw(w.db, on, "asked again", LATER));
  const again = await w.db.write(() => ask(w.db, ITEM, { ...askSpec(["ann", "mia"]), inbox: on.inbox, keepInbox: true, normalInbox: on.normalInbox }, LATER));

  // The other decision in the plan is unchanged, so it still moves; the stale one does not.
  const moved = await w.db.write(() => applyLapsedRestores(w.db, plan, EVEN_LATER));
  assert.deepEqual(moved.map((m) => m.question), [other.id], "only the unchanged decision moves");
  assert.deepEqual((await loadQuestion(w.db, again.id))?.inbox, ["lee"], "the copy is left with lee for now");

  const later = await w.db.write(() => restoreLapsedDecisions(w.db, EVEN_LATER));
  assert.deepEqual(later.map((m) => [m.question, m.to]), [[again.id, ["ann", "mia"]]], "a later sweep moves the copy");
});

test("a decision given to someone else between the read and the write is not moved", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  const on = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann", "mia"]), AT));
  await setPermission(w, { lee: "read" });
  const plan = await planLapsedRestores(w.db);

  const by = { login: "root", role: "operator", canWrite: async () => true };
  assert.equal((await w.db.write(() => reassignDecision(w.db, { item: ITEM, questionId: on.id, to: "mia", by, at: LATER }))).ok, true);
  assert.deepEqual(await w.db.write(() => applyLapsedRestores(w.db, plan, EVEN_LATER)), [], "it is with mia now");
  assert.deepEqual((await loadQuestion(w.db, on.id))?.inbox, ["mia"]);
});

test("clearing the setting between the read and the write still moves a decision the setting routed", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  const on = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann", "mia"]), AT));
  await setPermission(w, { lee: "read" });
  const plan = await planLapsedRestores(w.db);

  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", null));
  const moved = await w.db.write(() => applyLapsedRestores(w.db, plan, LATER));
  assert.deepEqual(moved.map((m) => [m.question, m.to]), [[on.id, ["ann", "mia"]]], "the decision is keyed on the question, not the setting");
  assert.deepEqual((await loadQuestion(w.db, on.id))?.inbox, ["ann", "mia"]);
});

test("a legacy decision (no normal inbox kept) whose assignee changed between the read and the write is still moved back to the item's normal inbox", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  const legacy = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann"]), AT));
  const q = queryDb(w.db);
  await q.run(q.k.updateTable("main.questions").set({ normal_inbox: null }).where("id", "=", legacy.id));
  await setPermission(w, { lee: "read" });
  const plan = await planLapsedRestores(w.db);
  assert.deepEqual(plan.map((p) => [p.q.id, p.to]), [[legacy.id, await inboxOf(w.db, ITEM)]]);

  // The setting moves to mia after the read. The decision is still with lee alone and unchanged, so it goes back as read.
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "mia"));
  const moved = await w.db.write(() => applyLapsedRestores(w.db, plan, LATER));
  assert.deepEqual(moved.map((m) => m.question), [legacy.id]);
  assert.deepEqual((await loadQuestion(w.db, legacy.id))?.inbox, await inboxOf(w.db, ITEM));
});

test("a legacy decision a maintainer reassigned between the read and the write is not moved", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await w.db.write(() => setDecisionAssignee(w.db, "root", "app", "lee"));
  const legacy = await w.db.write(() => ask(w.db, ITEM, askSpec(["ann"]), AT));
  const q = queryDb(w.db);
  await q.run(q.k.updateTable("main.questions").set({ normal_inbox: null }).where("id", "=", legacy.id));
  await setPermission(w, { lee: "read" });
  const plan = await planLapsedRestores(w.db);

  const by = { login: "root", role: "operator", canWrite: async () => true };
  assert.equal((await w.db.write(() => reassignDecision(w.db, { item: ITEM, questionId: legacy.id, to: "mia", by, at: LATER }))).ok, true);
  assert.deepEqual(await w.db.write(() => applyLapsedRestores(w.db, plan, EVEN_LATER)), []);
  assert.deepEqual((await loadQuestion(w.db, legacy.id))?.inbox, ["mia"]);
});
