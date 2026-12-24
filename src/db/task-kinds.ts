// Once: the tasks table of a database made before the `plan` task kind gets the CHECK that allows it (src/task/contract.ts
// TASK_KINDS), in connect() (src/db.ts) and migratePg (src/db/pg-triggers.ts). A table that allows `plan` already is left alone.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";
import { widenCheck, widenCheckPg } from "./widen-check.ts";

export const widenTaskKinds = (db: DatabaseSync): void => widenCheck(db, "tasks", "'implement', 'do')", "'implement', 'plan', 'do')");

/** The tasks.kind CHECK of src/schema.sql, as Postgres gets it. */
const KIND_CHECK = "CHECK (kind IN ('review', 'fix', 'ci-fix', 'conflict', 'update', 'implement', 'plan', 'do'))";

/** The kind CHECK constraints of tasks that list `implement` without `plan`. */
export const widenTaskKindsPg = (client: PgClient): Promise<void> =>
  widenCheckPg(client, "tasks", "def LIKE '%''implement''%' AND def NOT LIKE '%''plan''%' AND def NOT LIKE '%pushes%'", "tasks_kind_plan_check", KIND_CHECK);
