// A durable operator request does not start Git. A separate, explicit executor records whether the ref was updated.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import type { Role } from "../src/dash/types.ts";
import { executeDeploy, reconcileDeploy } from "../src/deploy/requests.ts";
import { isSshRemote, pushDeploy } from "../src/deploy/push.ts";
import { exec } from "../src/github/exec.ts";
import { markUnsent } from "../src/github/unsent.ts";
import { openOperatorGit, operatorExec } from "../src/deploy/operator-git.ts";
import { fixupDir, Git } from "../src/github/git.ts";
import type { Db } from "../src/db/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { trackRepo } from "../src/repos.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "mcp-deploy-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// Set before any call: the cache of AutoCraft's commits is the fixup directory, and the remote is read per call.
process.env.AUTOCRAFT_FIXUP_DIR = join(dir, "fixups");
const savedSsh = process.env.GIT_SSH_COMMAND;
after(() => {
  if (savedSsh === undefined) delete process.env.GIT_SSH_COMMAND;
  else process.env.GIT_SSH_COMMAND = savedSsh;
});
// Only an ssh remote can deploy. This stand-in for ssh runs the remote command (git-receive-pack) on this host.
const fakeSsh = join(dir, "fake-ssh.sh");
writeFileSync(fakeSsh, '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n', { mode: 0o755 });
process.env.GIT_SSH_COMMAND = fakeSsh;
/** The ssh URL the deploy tool takes for the bare repository `path`. */
const sshRemote = (path: string): string => `ssh://deploy.invalid${path}`;
// Existing hermetic SSH transport, only used by this test. Production constructs its own isolated runner.
const testGit = () => new Git(exec, fixupDir(), "autocraft");

const git = (gitDir: string, ...args: string[]): string =>
  execFileSync("git", ["--git-dir", gitDir, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } }).trim();

/** A commit with the empty tree, on `parent` when given, in the bare repository `gitDir`. */
const commit = (gitDir: string, message: string, parent?: string): string =>
  git(gitDir, "commit-tree", "4b825dc642cb6eb9a060e54bf8d69288fbee4904", ...(parent ? ["-p", parent] : []), "-m", message);

const initBare = (path: string): string => {
  execFileSync("git", ["init", "--bare", "--quiet", path]);
  return path;
};

/** The cache of AutoCraft's commits (what deploy reads from) and a fresh production remote, each a bare repository. */
function repos(name: string): { cache: string; prod: string } {
  const cache = join(fixupDir(), "autocraft");
  mkdirSync(fixupDir(), { recursive: true });
  if (!existsSync(join(cache, "HEAD"))) initBare(cache);
  return { cache, prod: initBare(join(dir, name, "prod.git")) };
}

const dbs: Db[] = [];
after(async () => {
  for (const d of dbs) await d.close();
});
/** A database of its own (each test starts from no audit rows), tracking storytold/autocraft. */
async function scene(): Promise<Db> {
  const d = await connectDb(join(dir, `d${dbs.length}.db`));
  dbs.push(d);
  await trackRepo(d, "op", "storytold/autocraft");
  return d;
}

const env = (db: Db, login: string, role: Role): McpEnv => ({
  db, baseUrl: null, credential: "connector", canAnswer: true, expensive: () => 0, commandItems: () => 0,
  user: async () => ({ login, role, canWrite: async () => true, canRead: async () => true }) as never,
});
const call = (e: McpEnv, args: unknown, name = "deploy") => handleMcp(e, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as Promise<{ result: { isError?: boolean; content: { text: string }[] } }>;
const auditRows = (db: Db, action = "deploy-request") => queryDb(db).all(queryDb(db).k.selectFrom("audit").select(["login", "target", "details"]).where("action", "=", action));
const acceptMain = async (db: Db, sha: string) => {
  const q = queryDb(db);
  await q.run(q.k.insertInto("merge_repo_state").values({ repo: "autocraft", batch_size: 1, updated_at: new Date().toISOString(), main_sha: sha }));
};

async function request(db: Db, commit?: string): Promise<string> {
  const r = await call(env(db, "olive", "operator"), commit ? { commit } : {});
  assert.equal(r.result.isError, undefined, r.result.content[0]?.text);
  const id = r.result.content[0]?.text.match(/request ([\da-f-]+) recorded/)?.[1];
  assert.ok(id, r.result.content[0]?.text);
  return id;
}

test("MCP records the named commit without starting a push; an independent caller updates the ref", async () => {
  const db = await scene();
  const { cache, prod } = repos("push");
  const sha = commit(cache, "release");
  await acceptMain(db, commit(cache, "accepted tip", sha));
  const id = await request(db, sha);
  assert.throws(() => git(prod, "rev-parse", "--verify", "refs/heads/main"));
  const rows = await auditRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.login, "olive");
  assert.equal(JSON.parse(String(rows[0]!.details)).commit, sha);
  assert.match((await call(env(db, "olive", "operator"), { request_id: id }, "deploy_status")).result.content[0]!.text, /no push has started/iu);
  assert.equal(await executeDeploy(db, id, sshRemote(prod), testGit()), "ref-updated");
  assert.equal(git(prod, "rev-parse", "refs/heads/main"), sha);
  assert.match((await call(env(db, "olive", "operator"), { request_id: id }, "deploy_status")).result.content[0]!.text, /rollout and health are not confirmed/iu);
});

test("only the accepted full commit or its first-parent ancestor can be queued", async () => {
  const db = await scene();
  const { cache } = repos("bad-arg");
  const sha = commit(cache, "first parent");
  const feature = commit(cache, "side branch", sha);
  const merge = git(cache, "commit-tree", "4b825dc642cb6eb9a060e54bf8d69288fbee4904", "-p", sha, "-p", feature, "-m", "merge");
  await acceptMain(db, merge);
  for (const bad of ["main", "4b825dc", "--force", feature]) {
    const r = await call(env(db, "olive", "operator"), { commit: bad });
    assert.equal(r.result.isError, true, bad);
  }
  assert.equal((await auditRows(db)).length, 0);
  await request(db, sha);
});

test("an eligible default is pinned in the journal; no forced push or duplicate execution", async () => {
  const db = await scene();
  const { cache, prod } = repos("no-force");
  const older = commit(cache, "older accepted commit");
  const first = commit(cache, "first deployed", older);
  await acceptMain(db, first);
  const id = await request(db);
  const outcomes = await Promise.allSettled([executeDeploy(db, id, sshRemote(prod), testGit()), executeDeploy(db, id, sshRemote(prod), testGit())]);
  assert.equal(outcomes.filter((r) => r.status === "rejected").length, 1);
  assert.equal(outcomes.find((r) => r.status === "fulfilled")?.value, "ref-updated");
  assert.equal((await auditRows(db, "deploy-attempt")).length, 1);
  const next = await request(db);
  await assert.rejects(executeDeploy(db, next, sshRemote(prod), testGit()), /unresolved receiver outcome/u);
  await reconcileDeploy(db, id);
  assert.match((await call(env(db, "olive", "operator"), { request_id: id }, "deploy_status")).result.content[0]!.text, /operator verified/u);
  await assert.rejects(executeDeploy(db, id, sshRemote(prod), testGit()), /already attempted/u);
  assert.equal(await executeDeploy(db, next, sshRemote(prod), testGit()), "already-current");
  assert.equal(await executeDeploy(db, await request(db, older), sshRemote(prod), testGit()), "non-fast-forward");
  assert.equal(git(prod, "rev-parse", "refs/heads/main"), first);
});

test("post-receive failure does not make a Git ref update a successful rollout", async () => {
  const db = await scene();
  const { cache, prod } = repos("hook-failed");
  writeFileSync(join(prod, "hooks", "post-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const sha = commit(cache, "hook won't succeed");
  await acceptMain(db, sha);
  const id = await request(db);
  assert.equal(await executeDeploy(db, id, sshRemote(prod), testGit()), "ref-updated");
  assert.match((await call(env(db, "olive", "operator"), { request_id: id }, "deploy_status")).result.content[0]!.text, /not confirmed/iu);
});

test("records only a structured hook outcome for the requested commit", async () => {
  const db = await scene();
  const { cache, prod } = repos("hook-reports");
  const sha = commit(cache, "hook will report failure");
  await acceptMain(db, sha);
  writeFileSync(join(prod, "hooks", "post-receive"), `#!/bin/sh
echo 'unrelated host details' >&2
echo 'AUTOCRAFT_DEPLOY_RESULT ${sha} failed' >&2
exit 1
`, { mode: 0o755 });
  const id = await request(db);
  assert.equal(await executeDeploy(db, id, sshRemote(prod), testGit()), "hook-failed");
  const status = (await call(env(db, "olive", "operator"), { request_id: id }, "deploy_status")).result.content[0]!.text;
  assert.match(status, /hook reported failure/iu);
  assert.doesNotMatch(status, /unrelated host details/iu);
});

test("accepts SSH absolute and relative paths but not local paths or other protocols", () => {
  for (const remote of ["user@host:/srv/prod.git", "host:relative/prod.git", "ssh://user@host:1234/srv/prod.git"]) assert.ok(isSshRemote(remote), remote);
  for (const remote of ["/srv/prod.git", "./prod.git", "file:///srv/prod.git", "https://host/prod.git", "ssh://", "ssh://host", "host::repo", "-bad:repo", "host:path with spaces"]) assert.ok(!isSshRemote(remote), remote);
});

test("push distinguishes launch failure from uncertain transport outcome and never retries a push", async () => {
  const sha = "f".repeat(40);
  for (const [result, want] of [
    [{ code: 1, stdout: "", stderr: "", sent: false }, "not-started"],
    [{ code: 124, stdout: "", stderr: "connection lost", signal: "SIGTERM" }, "unconfirmed"],
  ] as const) {
    let calls = 0;
    const git = { git: async (_args: string[], opts: { timeoutMs: number; retryLocks: boolean }) => {
      calls += 1;
      assert.ok(opts.timeoutMs > 0 && opts.timeoutMs <= 1_200_000);
      assert.equal(opts.retryLocks, false);
      return result;
    } } as unknown as Git;
    assert.equal(await pushDeploy(git, sha, "user@host:/srv/prod.git"), want);
    assert.equal(calls, 1);
  }
});

test("a maintainer cannot create or read deployment requests, even with a known ID", async () => {
  const db = await scene();
  const { cache } = repos("maintainer");
  const sha = commit(cache, "release");
  await acceptMain(db, sha);
  const e = env(db, "mia", "maintainer");
  assert.match((await call(e, { commit: sha })).result.content[0]!.text, /only operators deploy/u);
  const id = await request(db);
  assert.match((await call(e, { request_id: id }, "deploy_status")).result.content[0]!.text, /only operators can read/u);
});

test("execution revalidates the pinned SHA against the latest accepted main after a rollback", async () => {
  const db = await scene();
  const { cache, prod } = repos("main-moved");
  const prior = commit(cache, "prior tip");
  const sha = commit(cache, "superseded candidate", prior);
  await acceptMain(db, sha);
  const id = await request(db);
  const q = queryDb(db);
  await q.run(q.k.updateTable("merge_repo_state").set({ main_sha: prior }).where("repo", "=", "autocraft"));
  assert.equal(await executeDeploy(db, id, sshRemote(prod), testGit()), "refused");
  assert.throws(() => git(prod, "rev-parse", "--verify", "refs/heads/main"));
});

test("the operator opens only a standalone private bare repository", async () => {
  const isolated = mkdtempSync(join(dir, "operator-"));
  const bare = initBare(join(isolated, "standalone.git"));
  assert.equal((await openOperatorGit(bare)).dir, bare);
  await assert.rejects(openOperatorGit(join(fixupDir(), "autocraft")), /standalone bare clone/u);
  const objectsInfo = join(bare, "objects", "info");
  writeFileSync(join(objectsInfo, "alternates"), join(fixupDir(), "autocraft", "objects") + "\n");
  await assert.rejects(openOperatorGit(bare), /standalone bare clone/u);
});

test("a confirmed launch failure is not an uncertain push", async () => {
  const git = { git: async () => { throw markUnsent(new Error("fixture did not start")); } } as unknown as Git;
  assert.equal(await pushDeploy(git, "e".repeat(40), "fixture:bare.git"), "not-started");
});

test("operator timeout settles when a local child still holds the output pipe", async () => {
  const fixture = `const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" }).unref();`;
  const started = Date.now();
  const r = await operatorExec(process.execPath, ["-e", fixture], { timeoutMs: 300 });
  assert.ok(r.signal);
  assert.ok(Date.now() - started < 5_000);
});

test("other Git rejections do not claim a known non-fast-forward refusal", async () => {
  const git = { git: async () => ({ code: 1, stdout: "!\tHEAD:refs/heads/main\t[remote rejected] (hook declined)\n", stderr: "" }) } as unknown as Git;
  assert.equal(await pushDeploy(git, "e".repeat(40), "fixture:bare.git"), "unconfirmed");
});
