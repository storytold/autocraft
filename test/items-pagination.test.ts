import assert from "node:assert/strict";
import { test } from "node:test";
import { itemsSnoozeRevision, observeItemsSnoozes, readLaterItemPages, subscribeItemsSnoozes, type ItemPage } from "../web/src/api/itemPagination.ts";

test("snoozing and clearing with the same nearest deadline retire pending cursor pages", async () => {
  const deadline = "2099-01-01T00:00:00.000Z";
  observeItemsSnoozes("first", deadline);
  const before = itemsSnoozeRevision();
  const oldResponse = Promise.withResolvers<ItemPage<string>>();
  const requested: string[] = [];
  const oldLoad = readLaterItemPages({ rows: ["old page"], next: "old cursor" }, 40, (cursor) => {
    requested.push(cursor);
    return oldResponse.promise;
  }, () => itemsSnoozeRevision() === before);
  assert.deepEqual(requested, ["old cursor"]);

  const revisions: number[] = [];
  const unsubscribe = subscribeItemsSnoozes(() => revisions.push(itemsSnoozeRevision()));
  observeItemsSnoozes("first,second", deadline);
  observeItemsSnoozes("first,second", deadline); // Another observer or an unrelated update can report the same state.
  observeItemsSnoozes("first", deadline);
  const latest = itemsSnoozeRevision();
  unsubscribe();
  assert.equal(revisions.length, 2);
  assert.ok(revisions[0]! > before && latest > revisions[0]!);

  // The new first page supplies the next cursor even while the old request is outstanding.
  const fresh = await readLaterItemPages({ rows: [], next: "fresh cursor" }, 1, async (cursor) => {
    requested.push(cursor);
    return { rows: ["fresh page"], next: "following cursor" };
  }, () => itemsSnoozeRevision() === latest);
  assert.deepEqual(fresh, { rows: ["fresh page"], next: "following cursor" });

  oldResponse.resolve({ rows: ["stale response"], next: "stale cursor" });
  assert.equal(await oldLoad, undefined);
  assert.deepEqual(requested, ["old cursor", "fresh cursor"]);
});

test("a server-observed expiry refreshes Items even if the browser clock is behind", () => {
  const near = "2099-01-01T00:00:00.000Z";
  const far = "2099-01-02T00:00:00.000Z";
  observeItemsSnoozes(undefined, near);
  const before = itemsSnoozeRevision();
  observeItemsSnoozes(undefined, far);
  const afterFirst = itemsSnoozeRevision();
  assert.ok(afterFirst > before);
  observeItemsSnoozes(undefined, null);
  assert.ok(itemsSnoozeRevision() > afterFirst);
});
