import { test } from "node:test";
import assert from "node:assert/strict";
import { needsPg, testDatabase } from "./test-db.ts";

test("afterCommit runs its callbacks in order once the outer write commits, drops them on rollback, and runs at once outside a write", async () => {
  const tdb = await testDatabase("CREATE TABLE t (id INTEGER PRIMARY KEY)");
  try {
    const db = await tdb.open();
    const ran: string[] = [];
    await db.write(async () => {
      db.afterCommit(() => void ran.push("outer"));
      await db.write(async () => db.afterCommit(() => void ran.push("nested")));
      db.afterCommit(() => {
        throw new Error("logged, not thrown");
      });
      assert.deepEqual(ran, [], "nothing runs before the commit");
    });
    assert.deepEqual(ran, ["outer", "nested"]);

    await assert.rejects(db.write(async () => {
      db.afterCommit(() => void ran.push("rolled back"));
      throw new Error("roll back");
    }));
    db.afterCommit(() => void ran.push("outside"));
    assert.deepEqual(ran, ["outer", "nested", "outside"]);
  } finally {
    await tdb.close();
  }
});

test("afterRollback undoes once when the outer write rolls back, the last queued first; a commit drops it, and outside a write it does nothing", async () => {
  const tdb = await testDatabase("CREATE TABLE t (id INTEGER PRIMARY KEY)");
  try {
    const db = await tdb.open();
    const ran: string[] = [];
    await assert.rejects(db.write(async () => {
      db.afterRollback(() => void ran.push("outer"));
      await db.write(async () => db.afterRollback(() => void ran.push("nested")));
      db.afterRollback(() => {
        throw new Error("logged, not thrown");
      });
      assert.deepEqual(ran, [], "nothing runs before the rollback");
      throw new Error("roll back");
    }), /roll back/);
    assert.deepEqual(ran, ["nested", "outer"]);

    await db.write(async () => db.afterRollback(() => void ran.push("committed")));
    db.afterRollback(() => void ran.push("outside"));
    assert.deepEqual(ran, ["nested", "outer"]);
  } finally {
    await tdb.close();
  }
});

test("afterRollback in an attempt that rolls back to its savepoint runs only what the attempt queued, once; the earlier undo is kept and dropped by the commit", { skip: needsPg }, async () => {
  const tdb = await testDatabase("CREATE TABLE t (id INTEGER PRIMARY KEY)");
  try {
    const db = await tdb.open();
    assert.equal(db.dialect, "postgres");
    const ran: string[] = [];
    await db.write(async () => {
      db.afterRollback(() => void ran.push("before"));
      await assert.rejects(db.attempt(async () => {
        db.afterRollback(() => void ran.push("inside"));
        throw new Error("attempt failed");
      }), /attempt failed/);
      assert.deepEqual(ran, ["inside"], "the attempt's undo ran when it rolled back to its savepoint");
    });
    assert.deepEqual(ran, ["inside"], "the commit ran no undo, and the inside one did not run again");
  } finally {
    await tdb.close();
  }
});
