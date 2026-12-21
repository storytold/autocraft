import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseItemQuery } from "../src/core/item-query.ts";
import { asked } from "../src/dash/api/repos.ts";
import { get as home } from "../src/dash/api/v2/home.ts";
import { list as items } from "../src/dash/api/v2/items.ts";
import { setSnooze } from "../src/dash/api/v2/request.ts";
import { myItemsV2 } from "../src/dash/mcp/v2.ts";
import type { Req } from "../src/dash/types.ts";
import { answerQuestion, insertQuestion, loadQuestion, moveOpenQuestion, withdrawQuestion } from "../src/data/item/index.ts";
import { loadCoreList, loadInboxItems } from "../src/data/views/core-items.ts";
import type { Cause, ItemKey, Question, SnoozeChange } from "../src/item/contract.ts";
import { snooze } from "../src/item/questions.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

const item = (number: number): ItemKey => ({ repo: "app", number });
const at = (day: number) => new Date(Date.parse(T0) + day * 86_400_000).toISOString();

function req(login = "ann", query = "", options: Pick<Req, "json" | "scope"> = {}): Req {
  return { user: { login, role: "viewer", canRead: async () => false, canWrite: async () => false }, method: options.json ? "POST" : "GET",
    path: "", params: { repo: "app", n: "1" }, query: new URLSearchParams(query), form: new URLSearchParams(), csrf: "", nonce: "", ...options };
}

async function question(w: World, number: number, cause: Cause, text: string, askedAt: string, inbox = ["Ann", "lee"]): Promise<Question> {
  return insertQuestion(w.db, { item: item(number), kind: cause.kind, cause, text, askedAt, inbox, recommendation: [],
    options: [], taskId: cause.taskId ?? null });
}

async function coreIssue(w: World, number: number) {
  await w.issue(number);
  await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', ?, 'issue', 'asking', ?)").run(number, T0);
}

test("current questions show recorded answers and withdrawals from the same cause on the same item", async () => {
  const w = (current = await (await world()).repo());
  await coreIssue(w, 1);
  await coreIssue(w, 2);
  await coreIssue(w, 3);
  const cause = (head: string, taskId: number): Cause => ({ kind: "decision", head, taskId, rule: "uncovered" });
  const first = await question(w, 1, cause("old", 1), "Review skipped files.", at(1));
  await answerQuestion(w.db, first.id, { login: "lee", at: at(1), via: "dashboard" }, "Yes", [{ word: "merge", fullReview: false }]);
  const second = await question(w, 1, cause("old", 2), "Review skipped the config.", at(2));
  await withdrawQuestion(w.db, second.id, "A new head arrived.", at(3));
  const unrelated = await question(w, 1, { kind: "decision", rule: "regression", head: "old", taskId: 3 }, "Regressed?", at(3));
  await withdrawQuestion(w.db, unrelated.id, "Fixed.", at(3));
  const here = await question(w, 1, cause("new", 4), "Review skipped the config.", at(4));
  const independent = await question(w, 2, cause("new", 5), "Review skipped the config.", at(4));
  const malformed = await question(w, 3, cause("new", 5), "Review skipped the config.", at(4));
  await w.db.prepare("UPDATE questions SET inbox = '{' WHERE id = ?").run(malformed.id);

  const { inbox } = await home(w.db, req());
  assert.deepEqual(inbox.map((row) => row.question.id), [here.id, independent.id]);
  const prior = inbox[0]!.question.prior!;
  assert.deepEqual(prior.map((p) => p.id), [second.id, first.id]);
  assert.deepEqual(prior[0]!.outcome, { kind: "withdrawn", why: "A new head arrived." });
  assert.deepEqual(prior[1]!.outcome, { kind: "answered", by: "lee", text: "Yes" });
  assert.ok(prior[0]!.changes.includes("head"));
  assert.ok(prior[0]!.changes.includes("task"));
  assert.ok(!prior[0]!.changes.includes("wording") && prior[1]!.changes.includes("wording"));
  assert.deepEqual(inbox[0]!.question.yesRuns, []);
  assert.deepEqual(inbox[1]!.question.prior, []);
  assert.equal((await loadQuestion(w.db, here.id))?.state, "open");
});

test("snoozes are personal, expire without writes and disappear on move or resolution", async () => {
  const w = (current = await (await world()).repo());
  await coreIssue(w, 1);
  await coreIssue(w, 2);
  const cause = { kind: "cannot", rule: "ci-silent", head: null } as const;
  const open = await question(w, 1, cause, "Check CI.", at(1));
  const independent = await question(w, 2, cause, "Check CI.", at(2));
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  const post = (login: string, id: number, change: SnoozeChange, assignmentVersion = 0) =>
    setSnooze(w.db, req(login, "", { json: { question: id, assignmentVersion, ...change } }));
  const splitHome = (login = "ann") => home(w.db, req(login, "splitSnoozed=1"));
  assert.deepEqual(await post("ann", open.id, { until }), { until });
  const legacy = await home(w.db, req());
  assert.deepEqual(legacy.inbox.map((r) => r.question.id), [open.id, independent.id]);
  assert.deepEqual(legacy.snoozed, []);
  const split = await splitHome();
  assert.deepEqual(split.snoozed.map((r) => [r.question.id, r.until]), [[open.id, until]]);
  assert.deepEqual(split.inbox.map((r) => r.question.id), [independent.id]);
  assert.deepEqual((await splitHome("lee")).inbox.map((r) => r.question.id), [open.id, independent.id]);
  assert.equal((await asked(w.db, req())).questions, 1);
  const { data } = await myItemsV2(w.db, req().user);
  assert.deepEqual((data.askedOfYou as { item: string }[]).map((q) => q.item), ["app#2"]);
  const list = await loadCoreList(w.db, { repos: ["app"], query: parseItemQuery("is:asked"), reader: { login: "ann", staff: true }, limit: 10 });
  assert.deepEqual(list.items, [item(2)]);
  assert.equal((await loadInboxItems(w.db, ["app"], "Ann", until))[0]?.snoozedUntil, null, "reappears at expiry");
  const undo = { until: null, generation: split.snoozed[0]!.generation };
  await assert.rejects(post("outsider", open.id, undo), { status: 409 });
  await assert.rejects(post("ann", independent.id, { until }), { status: 409 });

  assert.deepEqual(await post("ann", open.id, undo), { until: null });
  assert.equal((await splitHome()).inbox.length, 2);
  await post("ann", open.id, { until });
  await w.db.write(() => moveOpenQuestion(w.db, open.id, ["Ann", "lee"], ["lee"]));
  await assert.rejects(post("ann", open.id, { until }), { status: 409 });
  await w.db.write(() => moveOpenQuestion(w.db, open.id, ["lee"], ["ann"]));
  const returned = await splitHome();
  assert.equal(returned.snoozed.length, 0);
  const assignmentVersion = returned.inbox.find((r) => r.question.id === open.id)!.assignmentVersion;
  await post("ann", open.id, { until }, assignmentVersion);
  assert.ok(await withdrawQuestion(w.db, open.id, "Obsolete.", at(3)));
  const fresh = await question(w, 1, cause, "Check the new run.", at(4));
  assert.equal(await snooze(w.db, item(1), open.id, "ann", assignmentVersion, { until }), false);
  assert.ok((await splitHome()).inbox.some((r) => r.question.id === fresh.id));
  assert.equal((await splitHome()).snoozed.length, 0);
  await post("ann", fresh.id, { until });
  assert.ok(await answerQuestion(w.db, fresh.id, { login: "lee", at: at(5), via: "dashboard" }, "Done", []));
  assert.equal((await splitHome()).snoozed.length, 0);
});

test("snooze requests from before a reassignment cannot change a returned decision", async () => {
  const w = (current = await (await world()).repo());
  await coreIssue(w, 1);
  const open = await question(w, 1, { kind: "cannot", rule: "ci-silent", head: null }, "Check CI.", at(1), ["ann"]);
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  const read = () => home(w.db, req("ann", "splitSnoozed=1"));
  const post = (assignmentVersion: number, change: SnoozeChange) =>
    setSnooze(w.db, req("ann", "", { json: { question: open.id, assignmentVersion, ...change } }));

  const [before] = (await read()).inbox;
  assert.ok(before);
  assert.deepEqual(await post(before.assignmentVersion, { until }), { until });
  // An older writer updates only inbox, through a separate connection to the same database.
  const oldWriter = await connectDb(w.file, { migrate: false, rowWrites: true });
  try {
    const update = oldWriter.prepare("UPDATE questions SET inbox = ? WHERE id = ?");
    await update.run(JSON.stringify(["lee"]), open.id);
    await update.run(JSON.stringify(["ann"]), open.id);
  } finally {
    await oldWriter.close();
  }

  await assert.rejects(setSnooze(w.db, req("ann", "", { json: { question: open.id, until } })), { status: 400 });
  await assert.rejects(post(before.assignmentVersion, { until }), { status: 409 });
  const [returned] = (await read()).inbox;
  assert.equal(returned?.question.id, open.id);
  assert.deepEqual(await post(returned.assignmentVersion, { until }), { until });

  const [snoozed] = (await read()).snoozed;
  assert.equal(snoozed?.question.id, open.id);
  const undo = { until: null, generation: snoozed.generation };
  await assert.rejects(post(before.assignmentVersion, undo), { status: 409 });
  assert.deepEqual(await post(snoozed.assignmentVersion, undo), { until: null });
});

test("Undo only removes the snooze seen by that tab, even when a newer snooze has the same deadline", async () => {
  const w = (current = await (await world()).repo());
  await coreIssue(w, 1);
  const open = await question(w, 1, { kind: "cannot", rule: "ci-silent", head: null }, "Check CI.", at(1));
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  const read = () => home(w.db, req("ann", "splitSnoozed=1"));
  const [row] = (await read()).inbox;
  assert.ok(row);
  const post = (change: SnoozeChange | { until: null }) =>
    setSnooze(w.db, req("ann", "", { json: { question: open.id, assignmentVersion: row.assignmentVersion, ...change } }));

  await post({ until });
  const [first] = (await read()).snoozed;
  assert.ok(first);
  const firstUndo = { until: null, generation: first.generation };
  await post({ until });
  const [second] = (await read()).snoozed;
  assert.equal(second?.until, first.until);
  await assert.rejects(post({ until: null }), { status: 400 });
  await assert.rejects(post(firstUndo), { status: 409 });
  assert.deepEqual((await read()).snoozed, [second]);

  const secondUndo = { until: null, generation: second.generation };
  assert.deepEqual(await post(secondUndo), { until: null });
  await post({ until });
  await assert.rejects(post(secondUndo), { status: 409 });
  const [latest] = (await read()).snoozed;
  assert.equal(latest?.until, until);
  assert.deepEqual(await post({ until: null, generation: latest.generation }), { until: null });
  assert.equal((await read()).inbox[0]?.question.id, open.id);
});

test("the snooze key follows personal visibility even when the nearest deadline stays the same", async () => {
  const w = (current = await (await world()).repo());
  await coreIssue(w, 1);
  await coreIssue(w, 2);
  const cause = { kind: "cannot", rule: "ci-silent", head: null } as const;
  const first = await question(w, 1, cause, "Check CI.", at(1));
  const second = await question(w, 2, cause, "Check CI.", at(2));
  const near = new Date(Date.now() + 30 * 60_000).toISOString();
  const far = new Date(Date.now() + 60 * 60_000).toISOString();

  assert.ok(await snooze(w.db, item(1), first.id, "ann", 0, { until: near }));
  const before = await asked(w.db, req());
  assert.ok(await snooze(w.db, item(2), second.id, "lee", 0, { until: far }));
  assert.deepEqual(await asked(w.db, req()), before);

  assert.ok(await snooze(w.db, item(2), second.id, "ann", 0, { until: far }));
  const after = await asked(w.db, req());
  assert.equal(after.nextSnooze, before.nextSnooze);
  assert.notEqual(after.snoozeKey, before.snoozeKey);
  const snoozed = (await loadInboxItems(w.db, ["app"], "ann", new Date().toISOString())).find((r) => r.id === second.id);
  assert.ok(snoozed?.snoozeGeneration);
  assert.ok(await snooze(w.db, item(2), second.id, "ann", 0, { until: null, generation: snoozed.snoozeGeneration }));
  assert.deepEqual(await asked(w.db, req()), before);
});

test("staff asked pages report the sidebar snooze key at the page's cutoff", async (t) => {
  const w = (current = await (await world()).repo());
  await coreIssue(w, 1);
  await coreIssue(w, 2);
  const open = await question(w, 1, { kind: "cannot", rule: "ci-silent", head: null }, "Check CI.", at(1));
  await question(w, 2, { kind: "cannot", rule: "ci-silent", head: null }, "Check CI.", at(2));
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at(2)) });
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  assert.ok(await snooze(w.db, item(1), open.id, "ann", 0, { until }));

  const get = (search: string, role: Req["user"]["role"] = "maintainer", cursor?: string) => {
    const request = req("ann", new URLSearchParams({ q: search, limit: "1", ...(cursor && { cursor }) }).toString());
    request.user.role = role;
    return items(w.db, request);
  };
  const before = await get("is:asked");
  assert.deepEqual(before.rows.map((r) => r.item), [item(2)]);
  assert.equal(before.next, null);
  assert.ok(before.snoozeKey);
  assert.equal(before.snoozeKey, (await asked(w.db, req())).snoozeKey);
  const negated = await get("-is:asked");
  assert.deepEqual(negated.rows.map((r) => r.item), [item(1)]);
  assert.equal(negated.snoozeKey, before.snoozeKey);
  assert.equal(Object.hasOwn(await get("is:open"), "snoozeKey"), false);
  assert.equal(Object.hasOwn(await get("is:asked", "viewer"), "snoozeKey"), false);

  t.mock.timers.setTime(Date.parse(until));
  const after = await get("is:asked");
  assert.equal(after.snoozeKey, "");
  assert.ok(after.next);
  const next = await get("is:asked", "maintainer", after.next);
  assert.deepEqual(next.rows.map((r) => r.item), [item(1)]);
  assert.equal(next.snoozeKey, after.snoozeKey);
});

test("the combined inbox keeps snoozed questions in its legacy order and cap", async () => {
  const w = (current = await (await world()).repo());
  const cause = { kind: "cannot", rule: "ci-silent", head: null } as const;
  const ids: number[] = [];
  for (let n = 1; n <= 21; n++) {
    await coreIssue(w, n);
    const askedAt = n === 1 ? at(2) : n === 2 ? at(1) : at(n);
    ids.push((await question(w, n, cause, "Check CI.", askedAt)).id);
  }
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  assert.ok(await snooze(w.db, item(1), ids[0]!, "ann", 0, { until }));

  const legacy = await home(w.db, req());
  assert.deepEqual(legacy.inbox.map((r) => r.question.id), ids.slice(0, 20));
  const split = await home(w.db, req("ann", "splitSnoozed=1"));
  assert.deepEqual(split.inbox.map((r) => r.question.id), ids.slice(1));
  assert.deepEqual(split.snoozed.map((r) => r.question.id), ids.slice(0, 1));
});

test("impact sorts current decisions by accessible open PRs explicitly waiting on them", async () => {
  const w = (current = await (await world()).repo());
  await putRepos(w.db, { name: "vault", visibility: "private", default_branch: "main" });
  await w.db.prepare("INSERT INTO tracked_repos (name, pipeline) VALUES ('vault', 1)").run();
  for (const n of [1, 2, 3]) {
    await coreIssue(w, n);
    await question(w, n, { kind: "decision", head: null, taskId: null }, "Proceed?", at(n));
  }
  const hidden = await insertQuestion(w.db, { item: { repo: "vault", number: 1 }, kind: "decision", text: "Hidden", askedAt: at(1),
    cause: { kind: "decision", head: null, taskId: null }, recommendation: [], options: [], taskId: null, inbox: ["ann"] });
  const wait = (repo: string, n: number, ref: string, waitKind = "item", kind = "pr") =>
    w.db.prepare("INSERT INTO item_state (repo, number, kind, state, wait_kind, wait_ref, wait_since, wait_detail, updated_at) VALUES (?, ?, ?, 'waiting', ?, ?, ?, ?, ?)")
      .run(repo, n, kind, waitKind, ref, T0, JSON.stringify(waitKind === "ci" ? { head: "sha13", total: 0 } : { why: "blocker" }), T0);
  await w.pr(11);
  await w.pr(12);
  await w.pr(13);
  await w.pr(14);
  await w.pr(16);
  await w.db.prepare("INSERT INTO security_scans (id, repo, state, started_by, started_at) VALUES (1, 'app', 'done', 'op', ?)").run(T0);
  await w.db.prepare(`INSERT INTO security_findings (repo, number, scan_id, area, title, severity, urgent, state, refs, reach, impact, fingerprint, created_at, updated_at, fix_pr)
    VALUES ('app', 50, 1, 'a', 't', 'high', 0, 'landing', '[]', 'r', 'i', 'fp', ?, ?, 16)`).run(T0, T0);
  await w.db.prepare("UPDATE items SET state = 'CLOSED' WHERE repo = 'app' AND number = 14").run();
  await wait("app", 11, "app#2");
  await wait("app", 12, "app#11");
  await wait("app", 13, "app#1", "ci");
  await wait("app", 14, "app#1");
  await wait("app", 15, "app#1", "item", "issue");
  await wait("app", 16, "app#1");
  await wait("vault", 11, "app#1");
  const patch = req("ann", "", { json: { question: hidden.id, until: null } });
  patch.params.repo = "vault";
  await assert.rejects(setSnooze(w.db, patch), { status: 404 });
  assert.deepEqual((await home(w.db, req())).inbox.map((r) => r.item.number), [1, 2, 3]);
  assert.deepEqual((await home(w.db, req("ann", "decisionOrder=impact"))).inbox.map((r) => [r.item.number, r.blockedPrs]), [[2, 1], [1, 0], [3, 0]]);
});
