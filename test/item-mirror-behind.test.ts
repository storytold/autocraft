// The facts of a merge's patch-unbuildable question that recorded the mirror's head (`mirror`): `github.mirrorBehind` names the pod's
// base when git says the mirror's default-branch head is an ancestor of it (the `mirror-behind` need), and nothing otherwise.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { forgetFactsCaches, installFactsDeps, loadFacts, type StartsUnder } from "../src/item/facts.ts";
import { T1, world, type World } from "./world-db.ts";

const POD_BASE = "1".repeat(40), BEHIND = "2".repeat(40), NEWER = "3".repeat(40), HEAD = "a".repeat(40), RUN_END = "4".repeat(40);
let current: World[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; installFactsDeps({}); forgetFactsCaches(); });

/** A merge of PR 1 at HEAD with an open patch-unbuildable question asked on POD_BASE; the mirror shows `mirror` now. */
async function setup(mirror: string, cause: Record<string, unknown>): Promise<World> {
  const w = await (await world()).repo();
  current.push(w);
  await w.pr(1, { head: HEAD, author: "dev1" });
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  await run(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, tries_since, updated_at)
    VALUES ('app', 1, 'pr', 'working', 'merge', 'op', ?, 'github', NULL, ?)`, T1, T1);
  await run("INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', 'success', '[]', '[]', ?, ?, ?)", mirror, T1, T1, T1);
  await run("INSERT INTO questions (repo, number, kind, text, recommendation, cause, asked_at, inbox, state) VALUES ('app', 1, 'decision', 'Merge?', '[]', ?, ?, '[]', 'open')", JSON.stringify({ kind: "cannot", head: HEAD, detail: "d", taskId: 41, ...cause }), T1);
  return w;
}

/** git's word: `behind` maps a commit to the commits that are its ancestors (so `base` holds them). */
function gitSays(ancestors: Record<string, string[]>, asked: string[][] = []): StartsUnder {
  return async (_repo, _n, base, shas) => {
    asked.push([base, ...shas]);
    return new Set(shas.filter((s) => (ancestors[base] ?? []).includes(s)));
  };
}

test("a question that recorded the mirror holds on the pod's base while the mirror is behind it: git is asked whether the mirror's head is an ancestor of the base", async () => {
  const w = await setup(BEHIND, { rule: "patch-unbuildable", defaultHead: POD_BASE, mirror: RUN_END });
  const asked: string[][] = [];
  installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), startsUnder: gitSays({ [POD_BASE]: [BEHIND] }, asked) });
  const f = await loadFacts(w.db, { repo: "app", number: 1 }, T1);
  assert.ok(f?.kind === "pr");
  assert.equal(f.github.mirrorBehind, POD_BASE, "the mirror's head is an ancestor of the base the pod built on");
  assert.deepEqual(asked, [[POD_BASE, BEHIND]], "git was asked about the mirror's head and the base, once");
});

test("the mirror past the pod's base is not behind it: no mirrorBehind, so the question does not hold on it", async () => {
  const w = await setup(NEWER, { rule: "patch-unbuildable", defaultHead: POD_BASE, mirror: RUN_END });
  installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), startsUnder: gitSays({ [POD_BASE]: [BEHIND] }) });
  const f = await loadFacts(w.db, { repo: "app", number: 1 }, T1);
  assert.ok(f?.kind === "pr");
  assert.equal(f.github.mirrorBehind, undefined);
});

test("a question stored without the mirror keeps the rule it was stored under: the mirror's lag is not read at all", async () => {
  const w = await setup(BEHIND, { rule: "patch-unbuildable", defaultHead: POD_BASE });
  const asked: string[][] = [];
  installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), startsUnder: gitSays({ [POD_BASE]: [BEHIND] }, asked) });
  const f = await loadFacts(w.db, { repo: "app", number: 1 }, T1);
  assert.ok(f?.kind === "pr");
  assert.equal(f.github.mirrorBehind, undefined);
  assert.deepEqual(asked, [], "no ancestry read for a question without the mirror");
});
