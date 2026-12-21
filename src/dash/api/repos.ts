// The Repos page, and what waits for the reader: open questions addressed to them and notes to them they have not read
// (GET /api/maintain/repos, /api/maintain/asked).
import { createHash } from "node:crypto";
import type { MaintainRepo } from "../../../web/src/api/types.ts";
import * as control from "../../data/control/index.ts";
import { liveCountsByRepo, unreadNotes } from "../../data/item/index.ts";
import { loadInboxItems, type InboxQuestion } from "../../data/views/core-items.ts";
import * as mirror from "../../data/mirror/index.ts";
import type { Db } from "../../db/index.ts";
import { mayRunRepo } from "../repo-access.ts";
import type { Req } from "../types.ts";
import { allVisibleRepos } from "./visible.ts";
import { reader, veiled } from "./v2/common.ts";
import type { Reader } from "./v2/reader.ts";

const WEEK_MS = 7 * 24 * 3600 * 1000;
const FAR = "9999-12-31";

/** The visible inbox count and the active personal snoozes behind it. */
export function summarizeInboxSnoozes(questions: readonly InboxQuestion[], r: Reader): { questions: number; nextSnooze: string | null; snoozeKey: string } {
  let count = 0, nextSnooze: string | null = null;
  const snoozes: [number, string][] = [];
  for (const row of questions) {
    if (veiled(r, row.item)) continue;
    if (!row.snoozedUntil) count++;
    else {
      snoozes.push([row.id, row.snoozedUntil]);
      if (!nextSnooze || row.snoozedUntil < nextSnooze) nextSnooze = row.snoozedUntil;
    }
  }
  const snoozeKey = snoozes.length ? createHash("sha256").update(JSON.stringify(snoozes)).digest("base64url") : "";
  return { questions: count, nextSnooze, snoozeKey };
}

/** What waits for the reader, for the sidebar: open questions addressed to them and unread notes to them on items they see (as Home); `count` is both. */
export async function asked(db: Db, req: Req): Promise<{ count: number; questions: number; notes: number; nextSnooze: string | null; snoozeKey: string }> {
  const repos = await allVisibleRepos(db, req);
  const [questions, rows, r] = await Promise.all([loadInboxItems(db, repos, req.user.login, new Date().toISOString()), unreadNotes(db, req.user.login, repos), reader(db, req)]);
  const notes = rows.filter((n) => !veiled(r, n.item)).length;
  const summary = summarizeInboxSnoozes(questions, r);
  return { count: summary.questions + notes, notes, ...summary };
}

/** The Repos page, for every role. Counts and switches are the reader's visible tracked repos; only who may act differs. */
export async function repos(db: Db, req: Req): Promise<MaintainRepo[]> {
  const names = await allVisibleRepos(db, req);
  if (!names.length) return [];
  const since = new Date(Date.now() - WEEK_MS).toISOString();
  const [tracked, open, mergedWeek, live, trips, mainFix] = await db.together(() => Promise.all([
    control.loadTrackedRepos(db, names),
    mirror.countItems(db, { repos: names, states: ["OPEN"] }, "repo"),
    mirror.countItems(db, { repos: names, mergedBetween: [since, FAR] }, "repo"),
    liveCountsByRepo(db, names),
    control.loadTrips(db, { keys: names.map(control.mergeBreakerKey) }),
    control.loadMainFixApprovals(db, names),
  ]));
  const out: MaintainRepo[] = [];
  for (const r of [...tracked.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const c = live.get(r.name);
    const canRun = await mayRunRepo(req.user, r.name);
    const trip = trips.get(control.mergeBreakerKey(r.name));
    out.push({ name: r.name, on: r.on, switches: { enabled: r.enabled, train: !trip, review: r.on, fix: r.fix, merge: r.merge, mainfix: mainFix.has(r.name) }, canRun, open: open.get(r.name) ?? 0, started: c?.started ?? 0, waiting: c?.waiting ?? 0, mergedWeek: mergedWeek.get(r.name) ?? 0 });
  }
  return out;
}
