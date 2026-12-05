// Repos of other owners: tracking owner/name, the owner each write and query uses, the home owner's repos unchanged, and a repo
// without an owner neither read nor written.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ghClosePr } from "../src/github/write.ts";
import { mainCiQuery, mainCiVars } from "../src/mainci/index.ts";
import { ownerOf, resetOwners, UnknownOwnerError } from "../src/owners.ts";
import { trackedOwners } from "../src/repos.ts";
import { runSync } from "../src/mirror.ts";
import { RepoError, setHomeOwner, trackRepo, trackRepoChecked } from "../src/repos.ts";
import { G } from "./guarded.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { saveSyncState, loadSyncState } from "../src/data/mirror/index.ts";
import { putRepos } from "./helpers/repos.ts";
import { testDatabase } from "./test-db.ts";

test("a fresh database tracks no repos and a later migration keeps tracked repos", async () => {
  const database = await testDatabase("", undefined, { empty: true });
  try {
    // Create the raw file first so SQLite does not copy the test template.
    await database.open();
    const db = await database.open({ app: true });
    assert.deepEqual(await db.all(db.k.selectFrom("tracked_repos").select("name")), []);
    assert.equal((await db.get(db.k.selectFrom("settings").select("value").where("key", "=", "tracked_seeded")))?.value, "1");

    await trackRepo(db, "t", "storytold/designcraft");
    await db.prepare("DELETE FROM settings WHERE key = 'schema_stamp'").run();
    const reopened = await database.open({ app: true });
    assert.deepEqual(await reopened.all(reopened.k.selectFrom("tracked_repos").select("name")), [{ name: "designcraft" }]);
  } finally {
    await database.close();
  }
});

test("a tracked repo of another owner is written to under its own owner; storytold repos are unchanged", async () => {
  resetOwners();
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "owners-")), "o.db"));
  assert.ok(await trackRepo(db, "t", "example-org/autocraft-sandbox"));
  await trackRepo(db, "t", "storytold/designcraft");
  assert.equal(ownerOf("autocraft-sandbox"), "example-org");
  assert.equal(ownerOf("designcraft"), "storytold");
  assert.deepEqual(await trackedOwners(db), ["example-org", "storytold"]);
  await assert.rejects(async () => await trackRepo(db, "t", "other/designcraft"), RepoError);
  await assert.rejects(async () => await trackRepo(db, "t", "bad owner/x"), RepoError);

  const seen: string[][] = [];
  const exec = async (_c: string, args: string[]) => { seen.push(args); return { code: 0, stdout: "", stderr: "" }; };
  const w = { db, login: "t" };
  await ghClosePr(w, G("autocraft-sandbox"), exec, { repo: "autocraft-sandbox", number: 3 }, { by: "fixed" }, "x");
  await ghClosePr(w, G("designcraft"), exec, { repo: "designcraft", number: 4 }, { by: "fixed" }, "x");
  assert.equal(seen[0]![seen[0]!.indexOf("--repo") + 1], "example-org/autocraft-sandbox");
  assert.equal(seen[1]![seen[1]!.indexOf("--repo") + 1], "storytold/designcraft");

  assert.deepEqual(mainCiVars(["autocraft-sandbox", "designcraft"]), { o0: "example-org", o1: "storytold" });
  assert.match(mainCiQuery(["a", "b"]), /^query\(\$o0: String!, \$o1: String!\)/);
});

const item = (repo: string, owner: string, number: number) => ({
  __typename: "Issue", repository: { name: repo, owner: { login: owner } }, number, title: `t${number}`, body: "", url: "u", author: { login: "a" },
  authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-11-02T10:00:00Z", closedAt: null, state: "OPEN",
  labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, stateReason: null, comments: { nodes: [] },
});

async function syncDb() {
  resetOwners();
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "owners-")), "o.db"));
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "designcraft", added_by: "t", added_at: "x", pipeline: 1 }));
  const marks = { synced_at: "2026-11-02T09:00:00Z", high_water: "2026-11-02T09:00:00Z", reconciled_at: "2026-11-02T09:00:00Z" };
  await putRepos(db, { name: "designcraft", owner: "storytold", ...marks });
  await setHomeOwner(db, "t", "storytold");
  await saveSyncState(db, { org_high_water: "2026-11-02T09:30:00Z", repos_refreshed_at: "2999-01-01T00:00:00Z", search_catchup_at: "2999-01-01T00:00:00Z" });
  return db;
}
const opts = { only: [], all: false, full: false, perRepo: false };

test("a search node of another owner's same-named repo is skipped", async () => {
  const db = await syncDb();
  const nodes = [item("designcraft", "example-org", 1), item("designcraft", "storytold", 2)];
  const client = { spent: 0, remaining: 4000 as number | null, async query() { return { search: { issueCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes } }; } };
  await runSync(db, client, opts, new Date("2026-11-02T10:05:00Z"));
  assert.deepEqual((await db.all(db.k.selectFrom("items").select("number").where("repo", "=", "designcraft"))).map((r) => r.number), [2]);
});

test("a failing fetch of another owner's repo leaves the storytold sync working", async () => {
  const db = await syncDb();
  const exists = async (o: string, n: string) => o === "example-org" && n === "sandbox";
  await trackRepoChecked(db, "t", "example-org/sandbox", exists);
  await assert.rejects(trackRepoChecked(db, "t", "example-org/designcraft", async () => true), /unique across owners|already known/);
  await assert.rejects(trackRepoChecked(db, "t", "example-org/nope", exists), /not found/);
  assert.equal(ownerOf("sandbox"), "example-org");
  await db.run(db.k.updateTable("repos").set({ synced_at: "2026-11-02T09:00:00Z" }).where("name", "=", "sandbox"));
  const client = {
    spent: 0, remaining: 4000 as number | null,
    async query(q: string, v: Record<string, unknown>) {
      if (v.owner === "example-org") throw new Error("HTTP 502");
      assert.ok(q.includes("search("));
      return { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [item("designcraft", "storytold", 5)] } };
    },
  };
  const r = await runSync(db, client, opts, new Date("2026-11-02T10:05:00Z"));
  assert.equal(r.mode, "search");
  assert.equal((await db.get(db.k.selectFrom("items").select((eb) => eb.fn.countAll<number>().as("n")).where("repo", "=", "designcraft")))!.n, 1);
});

test("a tracked repo without an owner is neither read nor written under a guessed owner", async () => {
  const db = await syncDb();
  await db.run(db.k.insertInto("tracked_repos").values({ name: "ownerless", added_by: "t", added_at: "x", pipeline: 1 }));
  const asked: unknown[] = [];
  const client = {
    spent: 0, remaining: 4000 as number | null,
    async query(_q: string, v: Record<string, unknown>) {
      asked.push(v);
      return { search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } };
    },
  };
  await runSync(db, client, opts, new Date("2026-11-02T10:05:00Z"));
  assert.ok(!JSON.stringify(asked).includes("ownerless"), "nothing is asked about the repo");
  const failure = await db.get(db.k.selectFrom("sync_repo_errors").select("message").where("repo", "=", "ownerless"));
  assert.match(failure?.message ?? "", /owner unknown/);

  const ran: string[][] = [];
  const exec = async (_c: string, args: string[]) => { ran.push(args); return { code: 0, stdout: "", stderr: "" }; };
  await assert.rejects(ghClosePr({ db, login: "t" }, G("ownerless"), exec, { repo: "ownerless", number: 1 }, { by: "fixed" }, "x"), UnknownOwnerError);
  assert.deepEqual(ran, []);
});
