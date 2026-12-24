// A database made before a pull request could ask a person while it is in the merge queue takes such a row once it is opened again.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { widenQueueStates, widenQueueStatesPg } from "../src/db/queue-states.ts";

test("the queue's states are widened on an old item_state table, its rows and indexes kept", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE item_state (repo TEXT, number INTEGER, state TEXT, merge_head TEXT, PRIMARY KEY (repo, number), CHECK (merge_head IS NULL OR state IN ('waiting', 'working'))) WITHOUT ROWID; CREATE INDEX item_state_queue ON item_state(repo, number) WHERE merge_head IS NOT NULL; INSERT INTO item_state VALUES ('app', 1, 'waiting', 'h1')");
  const ask = "UPDATE item_state SET state = 'asking' WHERE number = 1";
  assert.throws(() => db.exec(ask), /CHECK/);
  for (let i = 0; i < 2; i++) widenQueueStates(db);
  db.exec(ask);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'item_state_queue'").all().length, 1);
  assert.throws(() => db.exec("UPDATE item_state SET state = 'idle' WHERE number = 1"), /CHECK/);
  db.close();
});

test("on Postgres only the old constraint is swapped", async () => {
  const sent: string[] = [];
  const client = (names: string[]) => ({ query: async (sql: string) => { sent.push(sql); return { rows: sql.startsWith("SELECT") ? names.map((name) => ({ name })) : [] }; } }) as never;
  await widenQueueStatesPg(client([]));
  assert.equal(sent.length, 1, "a table made with it is left alone");
  await widenQueueStatesPg(client(["item_state_check7"]));
  assert.match(sent[2]!, /DROP CONSTRAINT "item_state_check7", ADD CONSTRAINT item_state_queue_check CHECK \(merge_head IS NULL OR state IN \('waiting', 'working', 'asking'\)\) NOT VALID/);
});
