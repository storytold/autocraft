// Once: the item_state table of a database made before a pull request could ask a person while it is in the merge queue gets the CHECK
// that allows it, in connect() (src/db.ts) and migratePg (src/db/pg-triggers.ts). A table that allows it already is left alone.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";
import { widenCheck, widenCheckPg } from "./widen-check.ts";

export const widenQueueStates = (db: DatabaseSync): void =>
  widenCheck(db, "item_state", "merge_head IS NULL OR state IN ('waiting', 'working')", "merge_head IS NULL OR state IN ('waiting', 'working', 'asking')");

export const widenQueueStatesPg = (client: PgClient): Promise<void> =>
  widenCheckPg(client, "item_state", "def LIKE '%merge_head IS NULL%' AND def LIKE '%''working''%' AND def NOT LIKE '%''asking''%'", "item_state_queue_check", "CHECK (merge_head IS NULL OR state IN ('waiting', 'working', 'asking'))");
