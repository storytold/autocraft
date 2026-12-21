import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { get } from "../src/dash/api/v2/bottlenecks.ts";
import type { Req } from "../src/dash/types.ts";
import { HOLD_MAX } from "../src/data/access/index.ts";
import { insertQuestion } from "../src/data/item/index.ts";
import { itemId, type ParkedKind, type WaitKind } from "../src/item/contract.ts";
import { putRepos } from "./helpers/repos.ts";
import { T0, T1, world, type World } from "./world-db.ts";

let w: World;
afterEach(() => w.close());

function req(query = "", scope?: string): Req {
  return { method: "GET", path: "", params: {}, query: new URLSearchParams(query), scope, form: new URLSearchParams(), csrf: "", nonce: "",
    user: { login: "reader", role: "viewer", canRead: async () => false, canWrite: async () => false } };
}

async function seed(number: number, wait: [WaitKind, string, object?] | null, opts: {
  repo?: string; kind?: "pr" | "issue"; since?: string; review?: boolean; closed?: boolean; queued?: boolean; parked?: ParkedKind;
} = {}) {
  const { repo = "app", kind = "pr", since = T1 } = opts;
  await w.db.run(w.db.k.insertInto("items").values({ repo, number, kind, state: opts.closed ? "CLOSED" : "OPEN", title: "A change", created_at: T0, updated_at: T1 }));
  await w.db.run(w.db.k.insertInto("item_state").values({
    repo, number, kind, state: opts.parked ? "parked" : wait ? "waiting" : "asking", goal: opts.review ? "review" : "merge", updated_at: T1,
    ...(opts.queued && { merge_head: "abc", merge_mode: "batch", merge_queued_at: T0 }),
    ...(wait && { wait_kind: wait[0], wait_ref: wait[1], wait_detail: JSON.stringify(wait[2] ?? {}), wait_since: since }),
    ...(opts.parked && { parked_kind: opts.parked, parked_by: "maintainer", parked_at: since }),
  }));
}

async function track(repo: string, visibility: "public" | "private") {
  await putRepos(w.db, { name: repo, visibility });
  await w.db.run(w.db.k.insertInto("tracked_repos").values({ name: repo, pipeline: 1 }));
}

test("a pre-queue decision groups direct and transitive dependants, counting only open merge PRs", async () => {
  w = await (await world()).repo();
  await track("lib", "public");
  await seed(1, null, { repo: "lib" });
  await insertQuestion(w.db, { item: { repo: "lib", number: 1 }, kind: "decision", cause: { kind: "decision", head: null, taskId: null },
    text: "Private discussion", askedAt: T0, inbox: [], recommendation: [], options: [], taskId: null });
  await seed(2, ["item", "lib#1"]);
  await seed(3, ["github", "item:app#3", { what: "upstream", item: { repo: "app", number: 2, extra: "secret" } }]);
  await seed(4, ["item", "lib#1"], { closed: true });
  await seed(5, ["item", "lib#1"], { kind: "issue" });
  await seed(6, ["item", "lib#1"], { review: true });
  await seed(7, ["runner", "login:person", { why: "offline" }]);
  await seed(8, ["runner", "login:person", { why: "offline" }], { since: "invalid" });
  const all = await get(w.db, req());
  assert.deepEqual(all.groups.map((g) => [g.kind, g.affected.length]), [["decision", 3], ["runner", 2]]);
  assert.equal(all.groups[0]!.oldest, new Date(T0).toISOString());
  assert.equal(all.groups[1]!.oldest, new Date(T1).toISOString());
  assert.deepEqual(all.groups[0]!.affected.map((a) => a.chain.map(itemId)), [["lib#1"], ["app#2", "lib#1"], []]);
  assert.doesNotMatch(JSON.stringify(all), /secret|Private discussion|person/);
  const filtered = await get(w.db, req("repo=app"));
  assert.deepEqual(filtered.groups.map((g) => g.affected.length), [2, 2]);
  assert.equal(filtered.groups[0]!.oldest, new Date(T1).toISOString());
  assert.deepEqual(filtered.groups[0]!.target, { repo: "lib", number: 1 });
  assert.deepEqual((await get(w.db, req("repo=lib"))).groups.map((g) => g.affected.length), [1]);
  assert.doesNotMatch(JSON.stringify(await get(w.db, req("", "app"))), /lib|decision/);
});

test("parked causes distinguish backlog items from items on hold", async () => {
  w = await (await world()).repo();
  await seed(1, null, { kind: "issue", parked: "backlog" });
  await seed(2, null, { kind: "issue", parked: "hold" });
  await seed(3, ["item", "app#1"]);
  await seed(4, ["item", "app#2"]);
  const { groups } = await get(w.db, req());
  assert.deepEqual(groups.map((g) => [g.reason, g.target?.number, g.affected.map((a) => a.item.number)]), [
    ["In the backlog", 1, [3]],
    ["On hold", 2, [4]],
  ]);
});

test("quiet and hidden PRs cannot add impact, identify a cause or bridge a chain", async () => {
  w = await (await world()).repo();
  await track("vault", "private");
  await seed(1, ["item", "app#999"]);
  await seed(999, ["item", "app#2"]);
  await seed(2, ["runner", "repo:app", { why: "busy" }]);
  await seed(3, ["item", "vault#987"]);
  await seed(987, ["item", "app#2"], { repo: "vault" });
  await seed(4, ["item", "app#2", { hidden: true }]);
  await w.db.prepare("INSERT INTO security_scans (id, repo, state, started_by, started_at) VALUES (1, 'app', 'done', 'op', ?)").run(T0);
  await w.db.prepare(`INSERT INTO security_findings (repo, number, scan_id, area, title, severity, urgent, state, refs, reach, impact, fingerprint, created_at, updated_at, fix_pr)
    VALUES ('app', 50, 1, 'a', 't', 'high', 0, 'landing', '[]', 'r', 'i', 'fp', ?, ?, 999)`).run(T0, T0);
  const result = await get(w.db, req());
  assert.doesNotMatch(JSON.stringify(result), /vault|999|987/);
  assert.deepEqual(result.groups.find((g) => g.kind === "runner")!.affected.map((a) => itemId(a.item)), ["app#2"]);
  assert.deepEqual(result.groups.flatMap((g) => g.affected.flatMap((a) => a.chain)), []);
  assert.deepEqual((await get(w.db, req("repo=vault"))).groups, []);

  const viaGithub = () => {
    const request = req();
    request.user.role = "maintainer";
    request.user.auto = true;
    return request;
  };
  await w.db.run(w.db.k.insertInto("repo_permissions").values({ login: "reader", repo: "app", permission: "write", checked_at: new Date().toISOString() }));
  assert.deepEqual((await get(w.db, viaGithub())).groups.find((g) => g.kind === "runner")?.affected.map((a) => a.item.number), [1, 2, 999]);
  await w.db.run(w.db.k.updateTable("repo_permissions").set({ permission: "read" }).where("login", "=", "reader"));
  assert.deepEqual(await get(w.db, viaGithub()), result);
});

test("the graph expires with a quiet upstream's repository grant even while the maintainer can write another repo", async (t) => {
  w = await (await world()).repo();
  await track("lib", "public");
  await seed(1, ["item", "lib#2"]);
  await seed(2, ["runner", "repo:lib", { why: "busy" }], { repo: "lib" });
  await w.db.prepare("INSERT INTO security_scans (id, repo, state, started_by, started_at) VALUES (1, 'lib', 'done', 'op', ?)").run(T0);
  await w.db.prepare(`INSERT INTO security_findings (repo, number, scan_id, area, title, severity, urgent, state, refs, reach, impact, fingerprint, created_at, updated_at, fix_pr)
    VALUES ('lib', 1, 1, 'a', 't', 'high', 0, 'landing', '[]', 'r', 'i', 'fp', ?, ?, 2)`).run(T0, T0);
  const expiresAt = Date.parse(T1) + HOLD_MAX;
  let now = expiresAt - 1;
  t.mock.method(Date, "now", () => now);
  await w.db.run(w.db.k.insertInto("repo_permissions").values([
    { login: "reader", repo: "lib", permission: "write", checked_at: new Date(T1).toISOString() },
    { login: "reader", repo: "app", permission: "write", checked_at: new Date(now).toISOString() },
  ]));
  const auto = (scope?: string) => {
    const r = req("repo=app", scope);
    r.user = { ...r.user, role: "maintainer", auto: true };
    return r;
  };
  const before = await get(w.db, auto());
  assert.equal(before.quietGrantMs, expiresAt - now);
  assert.deepEqual(before.groups[0]?.affected[0]?.chain.map(itemId), ["lib#2"]);
  assert.equal((await get(w.db, auto("app"))).quietGrantMs, null);

  now = expiresAt;
  assert.deepEqual(await get(w.db, auto()), await get(w.db, req("repo=app")));
});

test("cycles terminate at one cause, missing waits remain unknown and ordinary checks are omitted", async () => {
  w = await (await world()).repo();
  await seed(1, ["item", "app#2"]);
  await seed(2, ["item", "app#1"]);
  await seed(3, ["ci", "queue:app", { close: { kind: "resolution", behind: 2 } }], { queued: true });
  await seed(4, ["ci", "head:def", { running: 1, total: 1 }], { since: T0 });
  await seed(5, ["ci", "batch:5", { running: 1, batch: 5 }], { queued: true });
  await seed(6, ["ci", "main:app"]);
  await seed(7, ["ci", "main:app"], { since: T0 });
  await seed(8, ["runner", "repo:app", { task: "review" }]);
  await seed(9, ["item", "opaque"], { since: "bad" });
  await seed(10, ["ci", "head:abc", { stuck: ["check"] }]);
  const { groups } = await get(w.db, req());
  assert.deepEqual(groups.map((g) => [g.kind, g.affected.length]), [["cycle", 3], ["ci", 2], ["ci", 1], ["unknown", 1]]);
  assert.deepEqual(groups[0]!.affected[2]!.chain.map(itemId), ["app#2", "app#1", "app#2"]);
  assert.equal(groups[1]!.action, "main-ci");
  assert.equal(groups[3]!.oldest, null);
});

test("ties use the oldest known wait then the PR key, and absent endpoints never make broken links", async () => {
  w = await (await world()).repo();
  await seed(12, ["runner", "login:b", { why: "offline" }]);
  await seed(11, ["runner", "login:a", { why: "offline" }]);
  await seed(13, ["item", "app#99"], { since: T0 });
  await seed(14, ["item", "app#15"]);
  await seed(16, null);
  await w.pr(15);
  await w.db.run(w.db.k.insertInto("item_state").values({ repo: "app", number: 15, kind: "pr", state: "working", goal: "merge", updated_at: T0 }));
  const viewer = await get(w.db, req());
  const runners = viewer.groups.filter((g) => g.kind === "runner");
  assert.deepEqual(runners.map((g) => g.affected.map((a) => a.item.number)), [[11, 12]]);
  const staff = req();
  staff.user.role = "operator";
  const { groups } = await get(w.db, staff);
  assert.notEqual(groups[1]!.id, groups[2]!.id);
  assert.deepEqual(groups.map((g) => g.affected[0]!.item.number), [13, 11, 12, 14, 16]);
  assert.equal(groups[0]!.kind, "unknown");
  assert.deepEqual(groups[0]!.affected[0]!.chain, []);
  assert.deepEqual(groups[3]!.affected[0]!.chain.map(itemId), ["app#15"]);
  assert.equal(groups[4]!.oldest, null);
});

test("a viewer's group survives a change of first PR without identifying a personal runner", async () => {
  w = await (await world()).repo();
  await seed(1, ["runner", "login:a", { why: "offline" }]);
  await seed(2, ["runner", "login:b", { why: "offline" }]);
  const before = await get(w.db, req());
  await w.db.run(w.db.k.updateTable("items").set({ state: "CLOSED" }).where("number", "=", 1));
  const after = await get(w.db, req());
  assert.equal(after.groups[0]!.id, before.groups[0]!.id);
  assert.deepEqual(after.groups[0]!.affected.map((a) => a.item.number), [2]);
});

test("the start limit excludes unrelated and quiet waits and preserves cross-repo upstreams", async () => {
  w = await (await world()).repo();
  await track("lib", "public");
  await seed(1, ["item", "lib#1"]);
  await seed(1, ["item", "lib#2"], { repo: "lib", kind: "issue" });
  await seed(2, null, { repo: "lib", kind: "issue", parked: "hold" });

  // More quiet waiting PRs than the report could rank, all attached to one unpublished finding.
  const numbers = "WITH RECURSIVE n(num) AS (SELECT 3 UNION ALL SELECT num + 1 FROM n WHERE num < 50003)";
  await w.db.write(async () => {
    await w.db.prepare(`${numbers} INSERT INTO items (repo, number, kind, state, title, created_at, updated_at)
      SELECT 'lib', num, 'pr', 'OPEN', 'A change', ?, ? FROM n`).run(T0, T1);
    await w.db.prepare(`${numbers} INSERT INTO item_state (repo, number, kind, state, goal, parked_kind, parked_by, parked_at, updated_at)
      SELECT 'lib', num, 'pr', 'parked', 'merge', 'hold', 'maintainer', ?, ? FROM n`).run(T0, T1);
    await w.db.prepare("INSERT INTO security_scans (id, repo, state, started_by, started_at) VALUES (1, 'lib', 'done', 'op', ?)").run(T0);
    await w.db.prepare(`INSERT INTO security_findings (repo, number, scan_id, area, title, severity, state, refs, reach, impact, fingerprint, created_at, updated_at)
      VALUES ('lib', 1, 1, 'area', 'Finding', 'high', 'landing', '[]', 'reach', 'impact', 'fp', ?, ?)`).run(T0, T1);
    await w.db.prepare(`${numbers} INSERT INTO security_quiet_prs (repo, pr, finding) SELECT 'lib', num, 1 FROM n`).run();
  });

  const staff = req("repo=app");
  staff.user.role = "operator";
  const filtered = await get(w.db, staff);
  assert.deepEqual(filtered.groups.map((g) => [g.kind, g.affected[0]!.chain.map(itemId)]), [["hold", ["lib#1", "lib#2"]]]);
  assert.deepEqual((await get(w.db, req())).groups, filtered.groups);
  const unfiltered = req();
  unfiltered.user.role = "operator";
  await assert.rejects(get(w.db, unfiltered), { status: 422, message: /Too many waiting pull requests/ });
});

test("a long shared chain fails explicitly instead of returning a partial ranking", async () => {
  w = await (await world()).repo();
  await w.db.write(async () => {
    for (let n = 1; n <= 330; n++) await seed(n, ["item", `app#${n + 1}`]);
  });
  await assert.rejects(get(w.db, req()), { status: 422, message: /Merge dependency chains are too large/ });
});
