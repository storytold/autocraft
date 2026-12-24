// A table's CHECK widened on a database made before it (src/db/task-kinds.ts, src/db/queue-states.ts): SQLite cannot alter a CHECK, so
// the table is made again; Postgres swaps the constraint.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/**
 * Makes `table` again with `before` in its statement replaced by `after`, its rows copied and its keys and indexes kept. Its triggers are
 * dropped with it; connect() creates them again after this. A table without `before` is left alone.
 */
export function widenCheck(db: DatabaseSync, table: string, before: string, after: string): void {
  const sqlOf = () => (db.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined)?.sql ?? "";
  if (!sqlOf().includes(before)) return;
  const made = `${table}_widened`;
  db.exec("BEGIN IMMEDIATE");
  try {
    const sql = sqlOf();
    if (sql.includes(before)) {
      const indexes = (db.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table) as { sql: string }[]).map((r) => r.sql);
      const cols = (db.prepare(`PRAGMA main.table_info(${table})`).all() as { name: string }[]).map((c) => `"${c.name}"`).join(", ");
      db.exec(sql.replace(before, after).replace(new RegExp(`^CREATE TABLE\\s+(?:main\\.)?"?${table}"?`, "i"), `CREATE TABLE main.${made}`));
      db.exec(`INSERT INTO main.${made} (${cols}) SELECT ${cols} FROM main.${table}`);
      db.exec(`DROP TABLE main.${table}`);
      // Other tables' triggers name the table; the legacy rename leaves them as written, and the name is the table's again after it.
      db.exec("PRAGMA legacy_alter_table = ON");
      try { db.exec(`ALTER TABLE main.${made} RENAME TO ${table}`); } finally { db.exec("PRAGMA legacy_alter_table = OFF"); }
      for (const ix of indexes) db.exec(ix);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/**
 * Swaps the CHECK constraints of `table` whose definition matches `old` (a condition on pg_get_constraintdef(oid), `def`) for `check`,
 * named `name`, NOT VALID, so the table lock lasts through no scan. validateCheckPg validates it, in a transaction of its own.
 */
export async function widenCheckPg(client: PgClient, table: string, old: string, name: string, check: string): Promise<void> {
  const found = (await client.query(`SELECT name FROM (SELECT conname::text AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE conrelid = '${table}'::regclass AND contype = 'c') c WHERE ${old}`)).rows as { name: string }[];
  if (found.length) await client.query(`ALTER TABLE ${table} ${found.map((r) => `DROP CONSTRAINT "${r.name.replace(/"/g, '""')}"`).join(", ")}, ADD CONSTRAINT ${name} ${check} NOT VALID`);
}

/** Validates constraint `name` of `table` when a widening left it NOT VALID: the scan blocks no reads and no writes. */
export async function validateCheckPg(client: PgClient, table: string, name: string): Promise<void> {
  const open = (await client.query(`SELECT 1 FROM pg_constraint WHERE conrelid = '${table}'::regclass AND conname = '${name}' AND NOT convalidated`)).rows;
  if (open.length) await client.query(`ALTER TABLE ${table} VALIDATE CONSTRAINT ${name}`);
}
