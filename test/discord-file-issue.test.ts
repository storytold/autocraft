// Filing from Discord under the person's GitHub account: no token gives a stored-hashed sign-in state, the callback stores
// the token, a signed-in report is created with the footer and audited, junk and the per-login limit refuse, and
// forgetting removes the token and queues its revoke. "Submit for me" files as the GitHub App only, credits the reporter
// and stops at the per-person limit. No network: the provider, `gh` and the junk judges are fakes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { ALREADY_FILING, botRefusal, creditName, fileAsBot, fileIssue, forgetReporter, type FileHooks } from "../src/discord/file-issue.ts";
import { FilingRepoError, removeFilingRepo } from "../src/discord/filing-repos.ts";
import { FILING_HOLD_MS, holdFiling, releaseFilingHold, saveFilingRepo } from "../src/data/discord/index.ts";
import { setGithubIdentity } from "../src/github/identity.ts";
import { readReporter } from "../src/discord/reporter.ts";
import { TokenBox } from "../src/dash/server/crypto.ts";
import type { Provider, Tokens } from "../src/dash/server/provider.ts";
import { reporterSignIn } from "../src/dash/server/reporter-signin.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "discord-file-"));
const db = await connectDb(join(dir, "d.db"));
after(async () => { await db.close(); rmSync(dir, { recursive: true, force: true }); });
await putRepos(db, { name: "photocraft", visibility: "public" });
await db.run(db.k.insertInto("tracked_repos").values({ name: "photocraft" }).onConflict((oc) => oc.doNothing()));

const box = new TokenBox("s".repeat(40));
const tokens: Tokens = { access: "ghu_access", expiresAt: Date.now() + 3_600_000, refresh: "ghr_refresh", refreshExpiresAt: Date.now() + 86_400_000 };
const provider = {
  authorizeUrl: (state: string) => `https://github.example/authorize?state=${state}`,
  exchange: async (code: string) => (code === "good" ? tokens : null),
  identity: async () => ({ login: "octo", id: 7 }),
} as unknown as Provider;

const calls: { args: string[]; input?: string }[] = [];
let junk = false;
const hooks: FileHooks = {
  box, provider, baseUrl: "https://craft.example",
  exec: async (_cmd, args, opts) => { calls.push({ args, input: opts?.input }); return { code: 0, stdout: args[1] === "create" ? "https://github.com/home-org/photocraft/issues/41\n" : "", stderr: "" }; },
  judge: { jev: async () => (junk ? 0.95 : 0.05), haiku: async () => junk },
};
const deps = { db, log: () => {} };
const req = { reporter: "rep1", repo: "photocraft", title: "Export ignores quality", body: "Quality 40 gives the same size as 100.", kind: "bug" as const };

describe("filing from Discord", () => {
  test("no token: a sign-in link whose state is stored hashed; the callback stores the token", async () => {
    const r = await fileIssue(deps, req, hooks);
    assert.equal(r.status, "sign-in");
    const state = new URL((r as { url: string }).url).searchParams.get("state")!;
    assert.match((r as { url: string }).url, /^https:\/\/craft\.example\/discord\/github\/start\?state=/);
    const stored = (await db.get(db.k.selectFrom("reporter_states").select(["state_hash", "reporter"])))!;
    assert.equal(stored.state_hash, createHash("sha256").update(state).digest("hex"));
    assert.equal(stored.reporter, "rep1");

    const d = { db, box, provider, baseUrl: "https://craft.example" };
    const start = await reporterSignIn(d, new URL(`http://x/discord/github/start?state=${state}`), new Map(), "n");
    assert.match(start!.r.redirect!, /^https:\/\/github\.example\/authorize/);
    const cb = new URL(`http://x/discord/github/callback?state=${state}&code=good`);
    assert.equal((await reporterSignIn(d, cb, new Map(), "n"))!.r.status, 400, "needs the browser's cookie");
    const ok = await reporterSignIn(d, new URL(`http://x/discord/github/callback?state=${state}&code=good`), new Map([["__Host-craft_reporter", state]]), "n");
    assert.match(ok!.r.html!, /Signed in as octo\. Go back to Discord and press File it\./);
    assert.equal((await readReporter(db, box, "rep1"))!.tokens!.access, "ghu_access");
    assert.equal((await reporterSignIn(d, cb, new Map([["__Host-craft_reporter", state]]), "n"))!.r.status, 400, "the state is single use");
  });

  test("signed in: junk is refused, then the issue is created with the footer and audited", async () => {
    junk = true;
    assert.deepEqual(await fileIssue(deps, req, hooks), { status: "refused", reason: "That does not look like a bug report or a feature request." });
    assert.equal(calls.length, 0);
    junk = false;
    const r = await fileIssue(deps, req, hooks);
    assert.deepEqual(r, { status: "filed", number: 41, url: "https://github.com/home-org/photocraft/issues/41", login: "octo" });
    assert.equal(calls[0]!.input, "Quality 40 gives the same size as 100.\n\nFiled from Discord with AutoCraft.");
    assert.ok(calls[1]!.args.includes("bug"), "labelled");
    const a = (await db.get(db.k.selectFrom("audit").select(["login", "target", "details"]).where("action", "=", "discord-issue-open")))!;
    const det = JSON.parse(a.details!);
    assert.deepEqual([a.login, a.target, det.state, det.number, det.url], ["octo", "photocraft", "done", 41, "https://github.com/home-org/photocraft/issues/41"]);
    assert.ok(!a.details!.includes("Quality 40"), "the text is not kept in the audit row");
    assert.equal((await db.get(db.k.selectFrom("audit").select((eb) => eb.fn.countAll<number>().as("c")).where("action", "=", "discord-issue-label")))!.c, 1);
  });

  test("a fourth issue in 24 hours by the same login is refused", async () => {
    await fileIssue(deps, req, hooks);
    await fileIssue(deps, req, hooks);
    const r = await fileIssue(deps, req, hooks);
    assert.equal(r.status, "refused");
  });

  test("a refused filing gives its slot back", async () => {
    const filedCount = async () => (await db.get(db.k.selectFrom("discord_filed").select((eb) => eb.fn.countAll<number>().as("c"))))!.c;
    const before = await filedCount();
    junk = true;
    await fileIssue(deps, req, hooks);
    junk = false;
    assert.equal(await filedCount(), before);
  });

  test("forgetReporter removes the token and queues its revoke", async () => {
    assert.equal(await forgetReporter(db, "rep1"), true);
    assert.equal((await db.get(db.k.selectFrom("discord_filed").select((eb) => eb.fn.countAll<number>().as("c")).where("reporter", "=", "rep1")))!.c, 0);
    assert.equal(await readReporter(db, box, "rep1"), null);
    const q = (await db.get(db.k.selectFrom("user_token_revocations").select(["login", "kind", "aad"])))!;
    assert.deepEqual({ ...q }, { login: "octo", kind: "token", aad: "reporter_tokens:rep1" });
    assert.equal(await forgetReporter(db, "rep1"), false);
  });
});

describe("Submit for me", () => {
  test("the GitHub App files with the reporter credited, never as the box account, up to the per-person limit", async () => {
    const ran: { args: string[]; input?: string; token?: string }[] = [];
    const bot = {
      judge: hooks.judge, mint: async () => "ghs_install",
      exec: (async (_cmd, args, opts) => { ran.push({ args, input: opts?.input, token: opts?.env?.GH_TOKEN }); return { code: 0, stdout: args[1] === "create" ? "https://github.com/home-org/photocraft/issues/77\n" : "", stderr: "" }; }) as NonNullable<FileHooks["exec"]>,
    };
    const ask = { ...req, reporter: "rep2", reporterName: "@ana_1", drafted: true, destination: "home-org/photocraft" };
    assert.equal((await fileAsBot(deps, ask, bot)).status, "refused", "the box account never files for Discord");
    assert.equal(ran.length, 0);

    await setGithubIdentity(db, "test", "app");
    assert.equal(await botRefusal(db, "rep2", "photocraft"), null);
    assert.deepEqual(await fileAsBot(deps, ask, bot), { status: "filed", number: 77, url: "https://github.com/home-org/photocraft/issues/77" });
    assert.equal(ran[0]!.token, "ghs_install");
    assert.match(ran[0]!.input!, /\n\nReported on Discord by `@ana_1`\. Filed by AutoCraft on their behalf\.$/);
    assert.equal(creditName("Ana @everyone [x](https://evil.example)"), "Ana everyone x", "a free-form name carries no mention or link");
    const a = (await db.get(db.k.selectFrom("audit").select(["details"]).where("action", "=", "discord-issue-bot")))!;
    assert.equal(JSON.parse(a.details!).identity, "app");

    await fileAsBot(deps, ask, bot);
    await fileAsBot(deps, ask, bot);
    assert.notEqual(await botRefusal(db, "rep2", "photocraft"), null, "past the limit the draft offers only the GitHub link");
    assert.equal((await fileAsBot(deps, ask, bot)).status, "refused");
    assert.equal(ran.filter((r) => r.args[1] === "create").length, 3);
  });

  test("an issue found by a second press after the first lost its answer takes one slot, with its number", async () => {
    await putRepos(db, { name: "wordcraft", visibility: "public" });
    await db.run(db.k.insertInto("tracked_repos").values({ name: "wordcraft" }).onConflict((oc) => oc.doNothing()));
    const made: { title: string; body: string; at: string }[] = [];
    const url = "https://github.com/home-org/wordcraft/issues/5";
    const bot = { judge: hooks.judge, mint: async () => "ghs_install", exec: (async (_cmd, args, opts) => {
      if (args[0] === "api") return { code: 0, stdout: made.map((m) => JSON.stringify({ number: 5, url, ...m, by: "craft-bot[bot]", pr: false })).join("\n"), stderr: "" };
      if (args[1] !== "create") return { code: 0, stdout: "", stderr: "" };
      made.push({ title: args[args.indexOf("--title") + 1]!, body: opts!.input!, at: new Date().toISOString() });
      return { code: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" };
    }) as NonNullable<FileHooks["exec"]> };
    const ask = { ...req, repo: "wordcraft", reporter: "rep3", reporterName: "@eve_1", drafted: true, destination: "home-org/wordcraft" };
    assert.equal((await fileAsBot(deps, ask, bot)).status, "refused");
    assert.deepEqual(await fileAsBot(deps, ask, bot), { status: "filed", number: 5, url });
    assert.deepEqual((await db.all(db.k.selectFrom("discord_filed").select("number").where("reporter", "=", "rep3"))).map((r) => Number(r.number)), [5]);
    assert.equal(made.length, 1);
  });
});

describe("filing holds", () => {
  const botOf = (exec: NonNullable<FileHooks["exec"]>) => ({ judge: hooks.judge, mint: async () => "ghs_install", exec });

  test("a filing holds its repo: removing it from the list is refused until the filing ends", async () => {
    await saveFilingRepo(db, { owner: "example-studio", name: "quill", by: "op", at: new Date().toISOString(), audit: { mode: "submit" } });
    let during: unknown = "not asked";
    const bot = botOf((async (_cmd, args) => {
      if (args[1] === "create") {
        during = await removeFilingRepo(db, "op", "example-studio/quill").then(() => "removed", (e: unknown) => e);
      }
      return { code: 0, stdout: args[1] === "create" ? "https://github.com/example-studio/quill/issues/9\n" : "", stderr: "" };
    }) as NonNullable<FileHooks["exec"]>);
    const ask = { ...req, reporter: "rep7", repo: "quill", reporterName: "@ivy_1", drafted: true, destination: "example-studio/quill", title: "Hold while filing", body: "The list must not change under this draft." };
    assert.deepEqual(await fileAsBot(deps, ask, bot), { status: "filed", number: 9, url: "https://github.com/example-studio/quill/issues/9" });
    assert.ok(during instanceof FilingRepoError, "the removal during the filing is refused, not guessed at");
    assert.equal(await removeFilingRepo(db, "op", "example-studio/quill"), true, "once the filing has ended the removal goes through");
  });

  test("the same draft pressed twice at once files once; the second press is refused and files nothing", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const creates: string[] = [];
    const bot = botOf((async (_cmd, args, opts) => {
      if (args[1] === "create") { creates.push(opts?.input ?? ""); await gate; }
      return { code: 0, stdout: args[1] === "create" ? "https://github.com/home-org/photocraft/issues/81\n" : "", stderr: "" };
    }) as NonNullable<FileHooks["exec"]>);
    const ask = { ...req, reporter: "rep8", reporterName: "@ben_1", drafted: true, destination: "home-org/photocraft", title: "Pressed twice", body: "Same text both times." };
    const first = fileAsBot(deps, ask, bot);
    assert.deepEqual(await fileAsBot(deps, ask, bot), { status: "refused", reason: ALREADY_FILING });
    open();
    assert.equal((await first).status, "filed");
    assert.equal(creates.length, 1, "one issue was created");
  });

  test("a hold is kept in the database: a removal refuses it whatever process wrote it, and a lapsed one holds nothing", async () => {
    await saveFilingRepo(db, { owner: "example-studio", name: "reed", by: "op", at: new Date().toISOString(), audit: { mode: "submit" } });
    // A filing another process runs: its row is in the database, and this process's memory knows nothing of it.
    const later = new Date(Date.now() + 60_000).toISOString();
    await db.run(db.k.insertInto("discord_filing_holds").values({ draft: "other-process", repo: "example-studio/reed", token: "other-process-token", until: later }));
    await assert.rejects(removeFilingRepo(db, "op", "example-studio/reed"), FilingRepoError, "a filing held in the database refuses the removal");
    // A filing that crashed: its hold has lapsed, so it holds nothing.
    await db.run(db.k.updateTable("discord_filing_holds").set({ until: new Date(Date.now() - 1000).toISOString() }).where("draft", "=", "other-process"));
    assert.equal(await removeFilingRepo(db, "op", "example-studio/reed"), true, "a lapsed hold does not block the removal");
  });

  test("an expired hold taken again by another filing is not released by the old filing's finally", async () => {
    const draft = "reacquired-draft";
    const repo = "example-studio/reed";
    const t0 = Date.now();
    const iso = (ms: number): string => new Date(ms).toISOString();
    // Filing A holds the draft; it runs past its hold.
    assert.equal(await holdFiling(db, { draft, repo, token: "filing-a", nowIso: iso(t0), untilIso: iso(t0 + FILING_HOLD_MS) }), true);
    // Once A's hold has lapsed, filing B presses the same draft and takes the hold.
    const later = t0 + FILING_HOLD_MS + 1000;
    assert.equal(await holdFiling(db, { draft, repo, token: "filing-b", nowIso: iso(later), untilIso: iso(later + FILING_HOLD_MS) }), true, "a lapsed hold is taken again");
    // A's finally runs now: it releases nothing, so B's hold still refuses the same draft.
    await releaseFilingHold(db, draft, "filing-a");
    assert.equal(await holdFiling(db, { draft, repo, token: "filing-c", nowIso: iso(later + 1000), untilIso: iso(later + FILING_HOLD_MS) }), false, "the new hold is intact after the old finally");
    // B's own finally releases B's hold.
    await releaseFilingHold(db, draft, "filing-b");
    assert.equal(await holdFiling(db, { draft, repo, token: "filing-d", nowIso: iso(later + 2000), untilIso: iso(later + FILING_HOLD_MS) }), true, "the hold ends with its own filing");
  });

  test("two connections to the same database share the holds: one's hold refuses the other's press and removal, and either can release it", async () => {
    const other = await connectDb(join(dir, "d.db"));
    try {
      await saveFilingRepo(db, { owner: "example-studio", name: "sable", by: "op", at: new Date().toISOString(), audit: { mode: "submit" } });
      const draft = "cross-connection-draft";
      const repo = "example-studio/sable";
      const t0 = Date.now();
      const iso = (ms: number): string => new Date(ms).toISOString();
      assert.equal(await holdFiling(db, { draft, repo, token: "from-first", nowIso: iso(t0), untilIso: iso(t0 + FILING_HOLD_MS) }), true);
      assert.equal(await holdFiling(other, { draft, repo, token: "from-second", nowIso: iso(t0 + 1000), untilIso: iso(t0 + 1000 + FILING_HOLD_MS) }), false, "the other connection sees the hold and refuses the same draft");
      await assert.rejects(removeFilingRepo(other, "op", repo), FilingRepoError, "the other connection's removal is refused");
      await releaseFilingHold(other, draft, "from-first");
      assert.equal(await removeFilingRepo(db, "op", repo), true, "released from the other connection, the removal goes through here");
    } finally {
      await other.close();
    }
  });

  test("a release that fails leaves the row to lapse, and the filing's answer is returned, not the release's error", async () => {
    let failRelease = false;
    // This connection fails only the release's DELETE of the hold, once armed; every other statement runs as usual.
    const flaky = new Proxy(db, {
      get(target, prop) {
        if (prop === "run") {
          return async (q: Parameters<typeof db.run>[0]) => {
            const sql = q.compile().sql;
            if (failRelease && /^delete/i.test(sql) && sql.includes("discord_filing_holds") && sql.includes("token")) throw new Error("release failed");
            return target.run(q);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as typeof db;
    const bot = botOf((async (_cmd, args) => ({ code: 0, stdout: args[1] === "create" ? "https://github.com/home-org/photocraft/issues/93\n" : "", stderr: "" })) as NonNullable<FileHooks["exec"]>);
    const ask = { ...req, reporter: "rep9", reporterName: "@kit_1", drafted: true, destination: "home-org/photocraft", title: "Release fails", body: "The answer must survive a failed release." };
    failRelease = true;
    assert.deepEqual(await fileAsBot({ ...deps, db: flaky }, ask, bot), { status: "filed", number: 93, url: "https://github.com/home-org/photocraft/issues/93" }, "the filing's answer is returned when its release fails");
    failRelease = false;
    assert.equal((await db.all(db.k.selectFrom("main.discord_filing_holds").select("draft").where("repo", "=", "home-org/photocraft"))).length, 1, "the row is kept after the failed release");
    assert.deepEqual(await fileAsBot(deps, ask, bot), { status: "refused", reason: ALREADY_FILING }, "until it lapses, the kept row refuses the same draft");
    const past = new Date(Date.now() - 1000).toISOString();
    await db.run(db.k.updateTable("discord_filing_holds").set({ until: past }).where("repo", "=", "home-org/photocraft"));
    assert.notEqual((await fileAsBot(deps, ask, bot) as { reason?: string }).reason, ALREADY_FILING, "a lapsed row no longer refuses the draft");
  });

  test("a press drops the lapsed holds and keeps the live ones", async () => {
    const t0 = Date.now();
    const iso = (ms: number): string => new Date(ms).toISOString();
    const repo = "home-org/prune";
    await db.run(db.k.insertInto("main.discord_filing_holds").values([
      { draft: "prune-lapsed-a", repo, token: "lapsed-a", until: iso(t0 - 60_000) },
      { draft: "prune-lapsed-b", repo, token: "lapsed-b", until: iso(t0 - 1000) },
      { draft: "prune-live", repo, token: "live", until: iso(t0 + FILING_HOLD_MS) },
    ]));
    assert.equal(await holdFiling(db, { draft: "prune-new", repo, token: "new", nowIso: iso(t0), untilIso: iso(t0 + FILING_HOLD_MS) }), true);
    const left = (await db.all(db.k.selectFrom("main.discord_filing_holds").select("draft").where("repo", "=", repo).orderBy("draft"))).map((r) => r.draft);
    assert.deepEqual(left, ["prune-live", "prune-new"], "the lapsed rows are gone; the live hold and the new one remain");
    await releaseFilingHold(db, "prune-live", "live");
    await releaseFilingHold(db, "prune-new", "new");
  });
});
