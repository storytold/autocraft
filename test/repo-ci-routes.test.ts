// The repo-scoped routes a maintainer with write access uses (src/dash/api/admin.ts): the toolchain override and the CI rerun.
// A reader without write access is refused; each change is audited; a refusal says why. CI on or off and the extra CI scripts are
// set by operators only, through `autocraft-server ci`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ciRerunRoute, setToolchainRoute } from "../src/dash/api/admin.ts";
import { rerunCi, RERUN_COOLDOWN_MS, setCi } from "../src/autoci/index.ts";
import { createEnv } from "../src/build/envs.ts";
import { createTask } from "../src/build/tasks.ts";
import { ciRunKey, insertCiRun, loadCiRunsAt, loadTasks, saveRepoToolchains, updateCiRun } from "../src/data/build/index.ts";
import { listAuditPage } from "../src/data/control/index.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

const T = "2026-11-01T00:00:00.000Z";
const HEAD = "abcdef0123456789abcdef0123456789abcdef01";
const PR_HEAD = "a".repeat(40);

/** A request by `login` as a maintainer, with write access to the tracked repos when `writes` (and read access to all). */
const as = (role: string, writes: boolean, json?: unknown) => ({
  method: "POST", path: "", params: {}, query: new URLSearchParams(), form: new URLSearchParams(), csrf: "", nonce: "", json,
  user: { login: "fred", role, canWrite: async () => writes, canRead: async () => true },
}) as never;

async function instance(): Promise<Awaited<ReturnType<typeof connectDb>>> {
  const db = await connectDb(":memory:");
  await putRepos(db, [{ name: "app", visibility: "public" }, { name: "secret", visibility: "private" }]);
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "app", added_by: "op", added_at: T, pipeline: 1 }, { name: "secret", added_by: "op", added_at: T, pipeline: 1 }]));
  return db;
}

const refusal = async (p: Promise<unknown>): Promise<{ status?: number; message: string } | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    return { status: (e as { status?: number }).status, message: (e as Error).message };
  }
};

const actions = async (db: Awaited<ReturnType<typeof connectDb>>, action: string) => (await listAuditPage(db, { limit: 50, offset: 0 })).rows.filter((r) => r.action === action);

test("a maintainer with write access overrides the toolchain to a registered one that fits the default branch, and the change is audited", async () => {
  const db = await instance();
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust:test", "node-24": "node-24:test" } } }, "op");
  await saveRepoToolchains(db, [{ repo: "app", read: { sha: PR_HEAD, toolchain: "node-24", why: "package.json at the root, no Node version named" } }]);
  assert.equal((await refusal(setToolchainRoute(db, as("maintainer", false, { name: "app", toolchain: "node-24" }))))?.status, 403, "a reader without write is refused");
  const unregistered = await refusal(setToolchainRoute(db, as("maintainer", true, { name: "app", toolchain: "rust-nightly" })));
  assert.equal(unregistered?.status, 400);
  assert.match(unregistered!.message, /no build environment has a rust-nightly image/);
  const misfit = await refusal(setToolchainRoute(db, as("maintainer", true, { name: "app", toolchain: "rust-stable" })));
  assert.equal(misfit?.status, 400, "a Rust toolchain is refused for a Node repo");
  assert.match(misfit!.message, /does not fit the default branch's files \(package\.json at the root/);
  const set = await setToolchainRoute(db, as("maintainer", true, { name: "app", toolchain: "node-24" }));
  assert.deepEqual(set, { repo: "app", override: "node-24", toolchain: "node-24", source: "setting", why: "the repo's toolchain setting" });
  assert.equal((await actions(db, "repo-toolchain")).length, 1);
  assert.equal((await setToolchainRoute(db, as("maintainer", true, { name: "app", toolchain: "auto" }))).toolchain, "node-24", "auto always works");
});

test("a CI rerun is refused to a reader without write access, and names what it cannot rerun", async () => {
  const db = await instance();
  assert.equal((await refusal(ciRerunRoute(db, as("maintainer", false, { target: "app#9" }))))?.status, 403);
  const unknown = await refusal(ciRerunRoute(db, as("maintainer", true, { target: "app#9" })));
  assert.equal(unknown?.status, 400);
  assert.match(unknown!.message, /is not a pull request AutoCraft knows/);
  assert.equal((await refusal(ciRerunRoute(db, as("maintainer", true, { target: "app" }))))?.status, 400, "a target names a pull request or the default branch");
});

test("a manual CI rerun refuses closed PRs and switched-off repositories before it resets the run", async () => {
  const db = await instance();
  const head = "a".repeat(40);
  await db.prepare("INSERT INTO items (repo, number, kind, state, title, author, head_oid, head_ref, created_at, updated_at) VALUES ('app', 9, 'pr', 'OPEN', 'PR', 'lee', ?, 'fix', ?, ?)").run(head, T, T);
  await insertCiRun(db, { repo: "app", number: 9, head, taskId: null, at: T });
  const request = () => ciRerunRoute(db, as("maintainer", true, { target: "app#9" }));
  assert.match((await refusal(request()))!.message, /CI is turned off/);
  await setCi(db, "fred", "app", "autocraft");
  await db.run(db.k.updateTable("tracked_repos").set({ enabled: 0 }).where("name", "=", "app"));
  assert.match((await refusal(request()))!.message, /disabled in AutoCraft/);
  await db.run(db.k.updateTable("tracked_repos").set({ enabled: 1 }).where("name", "=", "app"));
  await db.run(db.k.updateTable("items").set({ state: "CLOSED" }).where("repo", "=", "app").where("number", "=", 9));
  assert.match((await refusal(request()))!.message, /not an open pull request/);
  assert.equal((await actions(db, "ci-rerun")).length, 0);
});

test("a rerun of a running run is refused while its task started under a minute ago, and allowed after", async () => {
  const db = await instance();
  const taskId = await createTask(db, { step: "ci", repo: "app", headSha: "abcdef0123456789abcdef0123456789abcdef01", plan: [{ name: "test", cmd: ["true"], network: "none", timeoutSec: 60 }] });
  await insertCiRun(db, { repo: "app", number: 0, head: "abcdef0123456789abcdef0123456789abcdef01", taskId, at: T });
  const queuedAt = Date.parse((await loadTasks(db, [taskId])).get(taskId)!.queuedAt);
  const t = { repo: "app", number: 0, head: "abcdef0123456789abcdef0123456789abcdef01" };
  const soon = await rerunCi(db, t, "fred", new Date(queuedAt + 1000).toISOString());
  assert.ok("refused" in soon && /try again/.test(soon.refused), "a second rerun right away is refused");
  const resumed = await rerunCi(db, t, "pipeline", new Date(queuedAt + 1000).toISOString(), { acceptRecent: true });
  assert.ok(!("refused" in resumed), "a retried pipeline effect can continue when CI has already restarted");
  assert.equal((await loadTasks(db, [taskId])).get(taskId)!.state, "queued", "the fresh task was not cancelled");
  assert.equal((await actions(db, "ci-rerun")).length, 0, "accepting the fresh run did not report a new rerun");
  const later = await rerunCi(db, t, "fred", new Date(queuedAt + RERUN_COOLDOWN_MS + 1000).toISOString());
  assert.ok(!("refused" in later), "a rerun after the cooldown goes ahead");
});

test("two reruns of one ended run at the same time: one restarts it, the other is refused as stale and audits nothing", async () => {
  const db = await instance();
  const id = (await insertCiRun(db, { repo: "app", number: 0, head: HEAD, taskId: null, at: T }))!;
  await updateCiRun(db, id, { state: "ended", conclusion: "success", endedAt: T });
  const t = { repo: "app", number: 0, head: HEAD };
  const results = await Promise.all([rerunCi(db, t, "fred"), rerunCi(db, t, "mia")]);
  const refused = results.filter((r): r is { refused: string } => "refused" in r);
  assert.equal(refused.length, 1, "exactly one rerun restarts the run");
  assert.match(refused[0]!.refused, /changed meanwhile/);
  assert.equal((await loadCiRunsAt(db, [t])).get(ciRunKey(t))!.state, "active");
  assert.equal((await actions(db, "ci-rerun")).length, 1);
});

test("a pass that ended a run after it was read stops a stale rerun from clearing the ended run's task", async () => {
  const db = await instance();
  const taskId = await createTask(db, { step: "ci", repo: "app", headSha: HEAD, plan: [{ name: "test", cmd: ["true"], network: "none", timeoutSec: 60 }] });
  const id = (await insertCiRun(db, { repo: "app", number: 0, head: HEAD, taskId, at: T }))!;
  const t = { repo: "app", number: 0, head: HEAD };
  const read = (await loadCiRunsAt(db, [t])).get(ciRunKey(t))!;
  assert.equal(read.state, "active");
  assert.ok(await updateCiRun(db, id, { state: "ended", conclusion: "success", endedAt: T }), "the pass ends the run");
  assert.equal(await updateCiRun(db, id, { taskId: null, attempts: 0 }, read), false, "the write is refused: the run is no longer the one read");
  assert.equal((await loadCiRunsAt(db, [t])).get(ciRunKey(t))!.taskId, taskId, "the ended run keeps its task");
});
