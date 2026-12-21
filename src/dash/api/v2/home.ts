// Home on the new core: the caller's inbox, delayed waits, per-repo counts and the runs in flight. GET /api/v2/home
import { loadInboxImpact, loadInboxItems, loadInboxQuestions, loadLabelCounts, loadLiveTasks, loadRepoCounts, loadWaitingItems, loadCards, loadLatestRuns } from "../../../data/views/core-items.ts";
import { views } from "../../../item/view.ts";
import { unreadNotes } from "../../../data/item/index.ts";
import { countFreshRunners } from "../../../data/runners/index.ts";
import type { Req } from "../../types.ts";
import { visibleRepos } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { questionHistory, questionShape, reader, refOf, veilEntry, veiled } from "./common.ts";
import type { HomeResponse } from "./shapes.ts";

const LIST = 20;
const WAITING_SCAN = 200;
const RUNNING = 100;

export async function get(db: Db, req: Req): Promise<HomeResponse> {
  const repos = await visibleRepos(db, req);
  const r = await reader(db, req);
  const [inboxRows, waitingKeys, counts, perRepo, live, noteRows, connected] = await Promise.all([
    loadInboxItems(db, repos, req.user.login, new Date().toISOString()), loadWaitingItems(db, repos, WAITING_SCAN), loadLabelCounts(db, repos), loadRepoCounts(db, repos), loadLiveTasks(db, repos, RUNNING),
    unreadNotes(db, req.user.login, repos), countFreshRunners(db, Date.now()),
  ]);
  const notesShown = noteRows.filter((n) => !veiled(r, n.item)).slice(0, LIST);
  const personal = inboxRows.filter((row) => !veiled(r, row.item));
  const impact = await loadInboxImpact(db, personal.map((row) => row.item), repos, r.quiet);
  const count = (k: (typeof personal)[number]) => impact.get(refOf(k.item)) ?? 0;
  const splitSnoozed = req.query.get("splitSnoozed") === "1";
  const inboxCandidates = splitSnoozed ? personal.filter((row) => !row.snoozedUntil) : personal;
  if (req.query.get("decisionOrder") === "impact") inboxCandidates.sort((a, b) => count(b) - count(a));
  else if (!splitSnoozed) inboxCandidates.sort((a, b) => a.id - b.id);
  const snoozedRows = splitSnoozed ? personal.filter((row) => row.snoozedUntil) : [];
  const shown = [...inboxCandidates.slice(0, LIST), ...snoozedRows];
  const inboxKeys = shown.map((row) => row.item);
  const keys = [...inboxKeys, ...waitingKeys, ...notesShown.map((n) => n.item)];
  const [vs, cards, runs, history] = await Promise.all([
    views(db, keys), loadCards(db, keys), loadLatestRuns(db, live.filter((t) => t.state === "running").map((t) => t.id)), loadInboxQuestions(db, inboxKeys),
  ]);
  const entry = (k: { repo: string; number: number }) => veilEntry(r, vs.get(refOf(k))!, cards.get(refOf(k)));
  const inbox: HomeResponse["inbox"] = [];
  const snoozed: HomeResponse["snoozed"] = [];
  for (const row of shown) {
    const k = row.item;
    const v = vs.get(refOf(k));
    if (!v?.question || v.question.id !== row.id) continue;
    const past = history.get(refOf(k)) ?? [];
    const current = past.find((q) => q.id === row.id && q.state === "open");
    if (!Array.isArray(current?.inbox) || !current.inbox.some((login) => typeof login === "string" && login.toLowerCase() === req.user.login.toLowerCase())) continue;
    const question = questionShape(v.question);
    question.prior = questionHistory(r, current, past);
    const result = { item: k, ...entry(k), question, blockedPrs: count(row), assignmentVersion: row.assignmentVersion };
    if (splitSnoozed && row.snoozedUntil && row.snoozeGeneration !== null) {
      snoozed.push({ ...result, until: row.snoozedUntil, generation: row.snoozeGeneration });
    } else inbox.push(result);
  }
  const notes: HomeResponse["notes"] = [];
  for (const n of notesShown) if (vs.get(refOf(n.item))) notes.push({ item: n.item, ...entry(n.item), note: { from: n.from, text: n.text, at: n.at } });
  const delayed: HomeResponse["delayed"] = [];
  for (const k of waitingKeys) {
    if (vs.get(refOf(k))?.delayed && delayed.length < LIST) delayed.push({ item: k, ...entry(k) });
  }
  const byRepo = new Map<string, HomeResponse["repos"][number]>(repos.map((repo) => [repo, { repo, queued: 0, working: 0, asking: 0, waiting: 0 }]));
  for (const c of perRepo) {
    const row = byRepo.get(c.repo);
    if (!row) continue;
    if (c.state === "working") row.working += c.n;
    else if (c.state === "asking") row.asking += c.n;
    else row.waiting += c.n;
  }
  for (const t of live) if (t.state === "queued") {
    const row = byRepo.get(t.item.repo);
    if (row) row.queued += 1;
  }
  const running: HomeResponse["running"] = [];
  let onRunners = 0;
  const perRunner = new Map<string, number>();
  for (const t of live) {
    if (t.state !== "running") continue;
    const runner = runs.get(t.id)?.runner?.login ?? null;
    running.push({ taskId: t.id, item: t.item, kind: t.kind, runner: r.staff ? runner : null, since: runs.get(t.id)?.claimedAt ?? t.createdAt });
    if (runner !== null) onRunners++;
    if (runner !== null && r.staff) perRunner.set(runner, (perRunner.get(runner) ?? 0) + 1);
  }
  return { counts, inbox, snoozed, notes, delayed, repos: [...byRepo.values()], running,
    runners: [...perRunner].map(([login, n]) => ({ login, runs: n })), runnerCount: r.staff ? { connected, runs: onRunners } : { connected: 0, runs: 0 } };
}
