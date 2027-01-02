// A review lists the binary files of its diff whose content it did not open (the Not checked section): worked out from the diff and
// the images the session opened, never from the model's words; information only, no finding and no question; a file listed once is
// not listed again at the same content; a push that only replaces a binary file gets its delta review, which lists it; and what a
// review that posts nothing listed goes to the status comment.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { gitBlobSizes, reviewBeforeRun, type ReviewContextDeps } from "../src/task/review/context.ts";
import { exec } from "../src/github/exec.ts";
import { Git } from "../src/github/git.ts";
import { loadOwners } from "../src/owners.ts";
import { reviewKind, withOpenedImages } from "../src/task/kinds/review.ts";
import { DELTA_PATH } from "../src/task/review/prompts.ts";
import { insertTask, latestReviewListsOf, listedUnopened, moveTask } from "../src/data/task/index.ts";
import { addWorkspaceCalls, loadOpenedImages } from "../src/data/build/index.ts";
import { statusText } from "../src/prstatus/status.ts";
import type { View } from "../src/item/contract.ts";
import { listedKey, type SessionInput, type SessionReport, type Task, type TaskResult } from "../src/task/contract.ts";
import type { TurnReply, TurnRequest } from "../src/task/session.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "review-not-checked-"));
const db = await connectDb(join(dir, "t.db"));
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

const T0 = "2026-12-30T10:00:00.000Z";
const item = { repo: "photocraft", number: 7 };
const FROM = "a".repeat(40), HEAD = "b".repeat(40);

/** A PR's view as the status comment reads it. */
const base: View = {
  item, kind: "pr", state: "waiting", label: "Waiting", line: "Waiting for CI.", headline: "Waiting for CI.", public: "Waiting for CI.", delayed: false, goal: "merge", fullReview: false,
  weight: 5, reviewed: false, people: { startedBy: "ann", approvedBy: "ann", heldBy: null, answeredBy: null }, question: null, parts: [], task: null, queue: null, wait: null, link: null, plan: null, planned: false, history: [],
};

const task = (over: Partial<Task> = {}): Task => ({
  id: 41, item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD,
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null, ...over,
});

const textDiff = "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1,2 @@\n fn a() {}\n+fn b() {}\n";
const added = (path: string, blob: string) => `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..${blob}\nBinary files /dev/null and b/${path} differ\n`;
const modified = (path: string, from: string, to: string) => `diff --git a/${path} b/${path}\nindex ${from}..${to} 100644\nBinary files a/${path} and b/${path} differ\n`;
const deleted = (path: string) => `diff --git a/${path} b/${path}\ndeleted file mode 100644\nindex 9abcdef..0000000\nBinary files a/${path} and /dev/null differ\n`;
const DOCX = "crates/validate/corpus/calibration/30-chart-external.docx";

const deps = (diff: string, o: Partial<ReviewContextDeps> = {}): ReviewContextDeps => ({
  baseRef: async () => "main",
  merged: async () => ({ ok: false, tooLarge: false, error: "unused" }),
  prDiff: async () => ({ ok: true, text: diff }),
  ownDiffs: async () => ({ ok: false, error: "unused" }),
  upstreams: async () => [],
  investigation: async () => null,
  blobSizes: async (_repo, _head, paths) => new Map(paths.map((p) => [p, 48 * 1024])),
  listed: async () => new Set(),
  ...o,
});

const inputOf = (t: Task, diff: string, context: SessionInput["context"]): SessionInput => ({
  task: t, item: { title: "Add a chart", body: "", comments: [] }, diff, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context,
});

const resultOf = (end: ReturnType<typeof reviewKind.end>): TaskResult => {
  assert.ok(end.end === "outcome" && end.outcome !== "failed" && end.result, `the review ends with a result: ${JSON.stringify(end)}`);
  return end.result;
};

/** The Not checked section of a post, up to the blank line after it. */
const section = (post: string | undefined): string => /\*\*Not checked:\*\*[^]*?(?=\n\n|$)/.exec(post ?? "")?.[0] ?? "";

test("a full review of a text change and an added .docx lists the .docx alone, as information that asks nothing", async () => {
  const diff = textDiff + added(DOCX, "1a2b3c4d");
  const t = task();
  const ctx = await reviewKind.context(db, t, deps(diff));
  const report = {
    outcome: "replied", summary: "Adds a chart.", checked: "Read src/lib.rs.", uncovered: [DOCX, "src/extra.rs"], opened: [],
    findings: [{ title: "Chart title is cut", detail: "d", severity: "low", blocking: false, file: "src/lib.rs", line: 2 }],
  } as unknown as SessionReport;
  const r = resultOf(reviewKind.end(t, report, inputOf(t, diff, ctx)));
  assert.deepEqual(r.unopened?.map((f) => f.path), [DOCX], "the .docx and nothing else");
  assert.ok((r.unopened?.[0]?.bytes ?? 0) > 0, "with its size");
  const shown = section(r.reply);
  assert.ok(shown.includes(DOCX) && shown.includes("added") && shown.includes("48 KB"), shown);
  assert.ok(!shown.includes("src/lib.rs"), "a text file is not listed");
  assert.ok(r.reply!.indexOf("Chart title is cut") < r.reply!.indexOf("**Not checked:**") && r.reply!.indexOf("**Not checked:**") < r.reply!.indexOf("What was checked"), "between the findings and what was checked");
  assert.ok(section(r.prReview?.body).includes(DOCX), "the pull request review carries it too");
  assert.ok(!r.uncovered?.includes(DOCX) && r.uncovered?.includes("src/extra.rs"), "the .docx is no unread file that asks or files a follow-up; other unread files stay");
  assert.ok(!r.findings?.some((f) => f.title.includes(DOCX)), "and no finding");

  // A model that claims to have opened it changes nothing: the harness alone sets `opened`, and only images count.
  const claimed = resultOf(reviewKind.end(t, { ...report, opened: [DOCX] } as unknown as SessionReport, inputOf(t, diff, ctx)));
  assert.deepEqual(claimed.unopened?.map((f) => f.path), [DOCX]);

  // Listed by an earlier review at the same blob: not listed again.
  const again = await reviewKind.context(db, t, deps(diff, { listed: async () => new Set([listedKey({ path: DOCX, blob: "1a2b3c4" })]) }));
  const quiet = resultOf(reviewKind.end(t, report, inputOf(t, diff, again)));
  assert.equal(quiet.unopened, undefined);
  assert.equal(section(quiet.reply), "");
  // Listed at another blob: listed, as its content changed.
  const changed = await reviewKind.context(db, t, deps(diff, { listed: async () => new Set([listedKey({ path: DOCX, blob: "9999999" })]) }));
  assert.deepEqual(changed.binaries?.map((f) => f.path), [DOCX]);
  // An earlier listing that cannot be read lists it, so the list is never lost.
  const unread = await reviewKind.context(db, t, deps(diff, { listed: async () => { throw new Error("db down"); } }));
  assert.deepEqual(unread.binaries?.map((f) => f.path), [DOCX]);
});

test("an image the session opened is not listed, one it did not open is listed as not opened, and a deleted file is not listed", async () => {
  const diff = textDiff + added("img/seen.png", "5e6f7a8") + added("img/unseen.webp", "6e6f7a8") + deleted("old/manual.pdf");
  const t = task({ scope: "final" });
  const ctx = await reviewKind.context(db, t, deps(diff));
  assert.deepEqual(ctx.binaries?.map((f) => f.path), ["img/seen.png", "img/unseen.webp"], "the deleted file is left out");
  for (const seen of ["/work/src/img/seen.png", "./img/seen.png", "img/../img/seen.png"]) {
    const r = resultOf(reviewKind.end(t, { outcome: "replied", summary: "Fine.", opened: [seen] } as unknown as SessionReport, inputOf(t, diff, ctx)));
    assert.deepEqual(r.unopened?.map((f) => f.path), ["img/unseen.webp"], `opened as ${seen}`);
    assert.equal(r.unopened?.[0]?.image, true);
  }
  // A path outside the tree is no image of the diff.
  const outside = resultOf(reviewKind.end(t, { outcome: "replied", summary: "Fine.", opened: ["/work/inputs/img/seen.png"] } as unknown as SessionReport, inputOf(t, diff, ctx)));
  assert.deepEqual(outside.unopened?.map((f) => f.path), ["img/seen.png", "img/unseen.webp"]);
  const v: View = { ...base, notChecked: outside.unopened };
  const shown = statusText(v, { slug: "bot", base: null }).line;
  assert.match(shown, /did not open/);
  assert.match(shown, /img\/unseen\.webp[^\n]*not opened/);
});

test("the review's turn carries the images the harness saw opened, never the model's list, and none when they cannot be read", async () => {
  const inner = async (): Promise<TurnReply> => ({ callId: "1", cost: 0, report: { outcome: "replied", summary: "s", opened: ["docs/spec.docx"] } as unknown as SessionReport });
  const req = { workspace: { id: "12" } } as unknown as TurnRequest;
  const seen: number[] = [];
  const got = await withOpenedImages(async (id) => { seen.push(id); return ["img/seen.png"]; }, inner)(req);
  assert.deepEqual((got.report as unknown as { opened: string[] }).opened, ["img/seen.png"]);
  assert.deepEqual(seen, [12], "read for the review's own workspace");
  const lost = await withOpenedImages(async () => { throw new Error("db down"); }, inner)(req);
  assert.equal((lost.report as unknown as { opened?: string[] }).opened, undefined, "a failed read leaves no list: every image counts as not opened");
});

test("the images a session opened are its successful image reads in its workspace", async () => {
  const ws = Number((await db.get(db.k.insertInto("workspaces").values({ repo: "photocraft", base_sha: HEAD, env_id: "pods", state: "ready", state_at: T0, created_at: T0, updated_at: T0 }).returning("id")))!.id);
  const image = JSON.stringify({ text: "img: image/png", images: [{ data: "AAAA", mimeType: "image/png" }], acct: { images: 1 } });
  const call = (path: string, o: { result?: string; run?: number | null; state?: string; tool?: string; ws?: number } = {}) => ({
    workspace_id: o.ws ?? ws, n: null, run_id: o.run === undefined ? 5 : o.run, tool: o.tool ?? "read", args: JSON.stringify({ path }), state: o.state ?? "done",
    result: o.result ?? image, created_at: T0, started_at: T0, deadline_at: null, finished_at: T0,
  });
  await addWorkspaceCalls(db, [
    call("/work/src/img/a.png"),
    call("img/b.png", { result: JSON.stringify({ text: "refused", isError: true }) }),
    call("img/c.png", { run: null }),
    call("img/d.png", { result: JSON.stringify({ text: "     1\tx" }) }),
    call("img/e.png", { state: "failed" }),
    call("img/f.png", { tool: "screenshot" }),
    call("img/g.png", { result: JSON.stringify({ text: "img", images: [{ mimeType: "image/png", bytes: 3, sha256: "x", note: "pruned" }] }) }),
  ]);
  assert.deepEqual(await loadOpenedImages(db, ws), ["/work/src/img/a.png", "img/g.png"]);
  assert.deepEqual(await loadOpenedImages(db, ws + 1000), []);
});

test("a later push that only replaces a binary file gets a delta review, which lists the file and otherwise posts nothing", async () => {
  const before = textDiff + modified(DOCX, "1111111", "2222222");
  const after = textDiff + modified(DOCX, "1111111", "3333333");
  const t = task({ scope: "delta", trigger: { from: FROM } });
  const d = deps(after, { ownDiffs: async () => ({ ok: true, before, after }) });
  assert.ok("task" in await reviewBeforeRun(db, t, d), "not accepted without a review");
  const same = await reviewBeforeRun(db, t, deps(after, { ownDiffs: async () => ({ ok: true, before: after, after }) }));
  assert.ok("end" in same, "the same content is still accepted without one");
  const ctx = await reviewKind.context(db, t, d);
  const delta = ctx.files.find((f) => f.path === DELTA_PATH)?.text ?? "";
  assert.ok(delta.includes(DOCX) && !delta.includes("fn b()"), "the delta holds the file and not the unchanged text");
  assert.deepEqual(ctx.binaries?.map((f) => [f.path, f.status]), [[DOCX, "modified"]]);
  const r = resultOf(reviewKind.end(t, { outcome: "replied", summary: "The new commit updates the document.", accepted: true } as SessionReport, inputOf(t, after, ctx)));
  assert.equal(r.accepted, true);
  assert.equal(r.reply, undefined, "an accepted delta with no finding posts nothing of its own");
  assert.equal(r.prReview, undefined);
  assert.deepEqual(r.unopened?.map((f) => f.path), [DOCX], "its result keeps the list for the status comment");
});

test("the status comment shows what reviews that posted nothing listed, once, and not what a later posted review listed", async () => {
  const now = new Date().toISOString();
  await db.run(db.k.insertInto("items").values({ repo: "photocraft", number: 7, kind: "pr", state: "OPEN", title: "Add a chart", body: "b", author: "alice", created_at: now, updated_at: now }));
  const other = { repo: "photocraft", number: 8 };
  await db.run(db.k.insertInto("items").values({ repo: "photocraft", number: 8, kind: "pr", state: "OPEN", title: "Other", body: "b", author: "alice", created_at: now, updated_at: now }));
  const done = async (on: typeof item, scope: Task["scope"], result: TaskResult) => {
    const t = await insertTask(db, { item: on, kind: "review", scope, pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, now);
    assert.ok(await moveTask(db, t.id, ["queued"], { state: "done", at: now, outcome: "replied", result }));
  };
  await done(item, "delta", { summary: "s", accepted: true, unopened: [{ path: DOCX, status: "modified", bytes: 2048, blob: "3333333" }, { path: "fonts/a.ttf", status: "added", blob: "4444444" }] });
  await done(item, "full", { summary: "s", reply: "posted", unopened: [{ path: "fonts/a.ttf", status: "added", blob: "5555555" }] });
  await done(other, "pre-merge", { summary: "s", unopened: [{ path: "x.zip", status: "added", blob: "6666666" }] });

  const { notChecked: shown } = await latestReviewListsOf(db, [item, other]);
  assert.deepEqual(shown.get("photocraft#7")?.map((f) => f.path), [DOCX], "the font's newest listing was posted in its review");
  assert.deepEqual(shown.get("photocraft#8")?.map((f) => f.path), ["x.zip"]);
  assert.deepEqual([...await listedUnopened(db, item)].sort(), [listedKey({ path: DOCX, blob: "3333333" }), listedKey({ path: "fonts/a.ttf", blob: "4444444" }), listedKey({ path: "fonts/a.ttf", blob: "5555555" })].sort());

  const o = { slug: "bot", base: null };
  const v: View = { ...base, notChecked: shown.get("photocraft#7")! };
  const s = statusText(v, o);
  assert.match(s.line, /\*\*Not checked:\*\* AutoCraft could not open these files\./);
  assert.ok(s.line.includes(`\`${DOCX}\` (modified, 2 KB)`), s.line);
  assert.equal(statusText({ ...v }, o).line, s.line, "the same list gives the same text, so the comment is not edited again");
  assert.doesNotMatch(statusText(base, o).line, /Not checked/);
});

test("the sizes come from the clone's tree at the reviewed head; a path it does not hold has none", async () => {
  loadOwners(() => ({ rows: [{ name: "app", owner: "acme" }], home: "acme" }));
  const git = new Git(exec, join(dir, "clones"), "app");
  await git.init();
  const blob = async (text: string): Promise<string> => (await git.must(["hash-object", "-w", "--stdin"], { input: text })).trim();
  const sub = (await git.must(["mktree"], { input: `100644 blob ${await blob("x".repeat(3000))}\tchart *[1].docx\n` })).trim();
  const root = (await git.must(["mktree"], { input: `040000 tree ${sub}\tdocs\n100644 blob ${await blob("abc")}\ta.bin\n` })).trim();
  const head = await git.commitMerge(root, [], "c", { name: "t", email: "t@example.com" }, "1700000000 +0000");
  const sizes = await gitBlobSizes("app", head, ["docs/chart *[1].docx", "a.bin", "gone.pdf"], git);
  assert.deepEqual([...sizes].sort(), [["a.bin", 3], ["docs/chart *[1].docx", 3000]]);
});
