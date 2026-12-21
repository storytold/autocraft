import assert from "node:assert/strict";
import { test } from "node:test";
import { itemsSnoozeExpiry, readLaterItemPages, recordSnoozeExpiry, subscribeItemsSnoozeExpiry, type ItemPage } from "../web/src/api/itemPagination.ts";

test("snooze expiry retires an in-flight later-page chain", async () => {
  const before = itemsSnoozeExpiry();
  const oldResponse = Promise.withResolvers<ItemPage<string>>();
  const requested: string[] = [];
  const oldLoad = readLaterItemPages({ rows: ["old page"], next: "old cursor" }, 40, (cursor) => {
    requested.push(cursor);
    return oldResponse.promise;
  }, () => itemsSnoozeExpiry() === before);
  assert.deepEqual(requested, ["old cursor"]);

  const expiries: string[] = [];
  const unsubscribe = subscribeItemsSnoozeExpiry(() => expiries.push(itemsSnoozeExpiry()));
  const expiry = "2026-12-21T12:00:00.000Z";
  recordSnoozeExpiry(expiry);
  recordSnoozeExpiry(expiry); // The rail and phone drawer can observe the same expiry.
  unsubscribe();
  assert.deepEqual(expiries, [expiry]);

  // The new first page supplies the next cursor even while the old request is outstanding.
  const fresh = await readLaterItemPages({ rows: [], next: "fresh cursor" }, 1, async (cursor) => {
    requested.push(cursor);
    return { rows: ["fresh page"], next: "following cursor" };
  }, () => itemsSnoozeExpiry() === expiry);
  assert.deepEqual(fresh, { rows: ["fresh page"], next: "following cursor" });

  oldResponse.resolve({ rows: ["stale response"], next: "stale cursor" });
  assert.equal(await oldLoad, undefined);
  assert.deepEqual(requested, ["old cursor", "fresh cursor"]);
});
