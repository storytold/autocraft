// The condition the lists of what waits on maintainers share: an item that waits on its author's deny (PausedWait `by: "author"`)
// keeps its open question, off those lists until the pause ends. It keeps the `main.` qualifier: a scoped handle's view of item_state
// would hide a row the list must still leave out.
import type { Expression, SqlBool } from "kysely";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { ItemKey } from "../../item/contract.ts";

/**
 * Condition: the item (`repo`, `number`) does not wait on its author's deny (PausedWait `by: "author"`, ref `author:<login>`). The open
 * question of such an item stays open, but leaves the lists of what waits on maintainers until the pause ends.
 */
export function notAuthorPaused(eb: kx.Eb, repo: kx.Ex, number: kx.Ex): Expression<SqlBool> {
  const w = kx.schemaEb(eb);
  return w.not(w.exists(w.selectFrom("main.item_state as ap").select(w.lit(1).as("one")).where("ap.repo", "=", kx.ref<string>(repo)).where("ap.number", "=", kx.ref<number>(number))
    .where("ap.state", "=", "waiting").where("ap.wait_kind", "=", "paused").where("ap.wait_ref", "like", "author:%")));
}

/**
 * The ids (`repo#number`) of `items` whose author (the carried PR's, else the mirror's) an operator denied on the Contributors page,
 * in any letter case and whatever the account: what the landing guards read right before a merge of the automatic merge rule's
 * (src/github/guard.ts). 1 statement per 500 items.
 */
export async function loadDeniedItems(db: Db, items: readonly ItemKey[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!items.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(items.map((k): [string, number] => [k.repo, k.number]))) {
    const rows = await q.all(q.k.selectFrom("main.item_state as s").leftJoin("main.items as i", (j) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
      .select(["s.repo", "s.number"]).where(kx.refIn(db, "s", part))
      .where((eb) => eb.exists(eb.selectFrom("main.whitelist_overrides as w").select(eb.lit(1).as("one")).where("w.status", "=", "deny")
        .where(kx.ciEq(db, "w.login", eb.fn.coalesce(kx.jsonText(db, eb.ref("s.carried_from"), "$.author"), "i.author"))))), { label: "item.deniedItems" });
    for (const r of rows) out.add(`${r.repo}#${Number(r.number)}`);
  }
  return out;
}

/** The numbers of the open PRs of `repo` whose author an operator denied (as loadDeniedItems reads it): for the merge train's load. 1 statement. */
export async function loadDeniedPrs(db: Db, repo: string): Promise<Set<number>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.item_state as s").leftJoin("main.items as i", (j) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
    .select("s.number").where("s.repo", "=", repo).where("s.kind", "=", "pr").where(kx.inList(db, "s.state", ["merged", "closed"], "text", true))
    .where((eb) => eb.exists(eb.selectFrom("main.whitelist_overrides as w").select(eb.lit(1).as("one")).where("w.status", "=", "deny")
      .where(kx.ciEq(db, "w.login", eb.fn.coalesce(kx.jsonText(db, eb.ref("s.carried_from"), "$.author"), "i.author"))))), { label: "item.deniedPrs" });
  return new Set(rows.map((r) => Number(r.number)));
}
