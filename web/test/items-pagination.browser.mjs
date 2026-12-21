// Run against non-mock Vite with node --test web/test/items-pagination.browser.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright-core");
const url = new URL("/items?q=is%3Aasked", process.env.AUTOCRAFT_WEB_URL ?? "http://127.0.0.1:5173");

function itemPage(number, next, presets = {}, snoozeKey) {
  const row = { item: { repo: "app", number }, kind: "issue", title: `Question ${number}`,
    label: "Needs answer", labels: [], people: {}, author: "reader", githubState: "open" };
  return { rows: [row], next, counts: {}, presets, unknown: [], repos: ["app"], snoozeKey };
}

function routeApi(page, asked, items) {
  return page.route((u) => u.pathname.startsWith("/api/"), async (route) => {
    const request = new URL(route.request().url());
    switch (request.pathname) {
      case "/api/me": return route.fulfill({ json: { login: "reader", role: "maintainer", writeRepos: ["app"], runRepos: ["app"] } });
      case "/api/repos/owners": return route.fulfill({ json: { owners: {}, slugs: {}, home: null } });
      case "/api/repos": return route.fulfill({ json: ["app"] });
      case "/api/maintain/asked": return route.fulfill({ json: asked() });
      case "/api/v2/items": return route.fulfill({ json: await items(request.searchParams.get("cursor")) });
      default: return route.fulfill({ status: 404, json: {} });
    }
  });
}

test("another tab changes snoozes while a selected second page and a pending page are open", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  const other = await context.newPage();
  await other.goto(new URL("/favicon.ico", url).href);
  // Simulate the server's core event on a write from the other tab.
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget {
      constructor() {
        super();
        window.onstorage = () => this.dispatchEvent(new MessageEvent("change", {
          data: JSON.stringify({ topics: ["core"], seqs: {} }),
        }));
      }
      close() {}
    };
  });
  const deadline = new Date(Date.now() + 60_000).toISOString();
  let snoozeKey = "first";
  let pending;
  await routeApi(page, () => ({ count: 2, snoozeKey, nextSnooze: snoozeKey ? deadline : null }), async (cursor) => {
    const number = Number(cursor ?? 1);
    const result = itemPage(number, String(number + 1), {}, snoozeKey);
    if (number === 3) await pending.promise;
    return result;
  });
  await page.goto(url.href);
  const more = page.getByRole("button", { name: "Show more" });
  // Set and undo leave the earliest deadline unchanged. The server then expires it before the browser clock does.
  for (const key of ["both", "first", ""]) {
    await more.click();
    await page.getByRole("checkbox", { name: /#2$/ }).check();
    pending = Promise.withResolvers();
    const started = page.waitForRequest(/cursor=3/);
    await more.click();
    await started;
    snoozeKey = key;
    await other.evaluate((value) => localStorage.setItem("snoozes", value), key);
    await page.getByText("Question 2").waitFor({ state: "hidden" });
    const response = page.waitForResponse(/cursor=3/);
    pending.resolve();
    await (await response).finished();
    await more.waitFor();
    assert.equal(await page.getByText("1 selected").count(), 0);
    assert.equal(await page.getByText(/Question [23]/).count(), 0);
  }
});

test("a cursor response with new snoozes restarts selection while the sidebar is stale", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => { window.EventSource = class extends EventTarget { close() {} }; });

  let changed = false;
  const cursors = [];
  await routeApi(page, () => ({ count: 2, snoozeKey: "", nextSnooze: null }), async (cursor) => {
    if (cursor === null) return changed ? itemPage(10, "11", {}, "new") : itemPage(1, "2", {}, "");
    cursors.push(cursor);
    if (cursor === "2") return itemPage(2, "3", {}, "");
    if (cursor === "3") return itemPage(3, "4", {}, "new");
    if (cursor === "4") return itemPage(4, null, {}, "new");
    return itemPage(11, null, {}, "new");
  });
  await page.goto(url.href);
  await page.getByRole("button", { name: "Show more" }).click();
  await page.getByRole("checkbox", { name: /#2$/ }).check();

  changed = true;
  const selectAll = page.getByRole("button", { name: "Select all in this result" });
  await selectAll.click();
  await page.getByText("Question 10", { exact: true }).waitFor();
  assert.deepEqual(cursors, ["2", "3"]);
  assert.equal(await page.getByText(/^Question [1-4]$/).count(), 0);
  assert.equal(await page.getByRole("region", { name: "Command for selected items" }).count(), 0);

  await selectAll.click();
  await page.getByText("2 selected", { exact: true }).waitFor();
  assert.equal(await page.getByRole("checkbox", { name: /#11$/ }).isChecked(), true);
});

test("a same-query first-page refresh drops old snooze pages and selection while the sidebar is stale", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget {
      constructor() {
        super();
        window.addEventListener("items-changed", () => this.dispatchEvent(new MessageEvent("change", {
          data: JSON.stringify({ topics: ["items"], seqs: {} }),
        })));
      }
      close() {}
    };
  });

  let changed = false;
  const pending = Promise.withResolvers();
  await routeApi(page, () => ({ count: 2, snoozeKey: "", nextSnooze: null }), async (cursor) => {
    if (cursor === null) return itemPage(1, changed ? "4" : "2", { needs: changed ? 1 : 2 }, changed ? "new" : "");
    if (cursor === "2") return itemPage(2, "3", {}, "");
    if (cursor === "3") {
      await pending.promise;
      return itemPage(3, null, {}, "");
    }
    return itemPage(4, null, {}, "new");
  });
  await page.goto(url.href);
  const more = page.getByRole("button", { name: "Show more" });
  await more.click();
  const first = page.getByRole("checkbox", { name: /#1$/ });
  await first.check();
  await page.getByRole("checkbox", { name: /#2$/ }).check();
  const started = page.waitForRequest(/cursor=3/);
  await more.click();
  await started;

  changed = true;
  await page.evaluate(() => window.dispatchEvent(new Event("items-changed")));
  await page.getByRole("radio", { name: /^Needs you/ }).getByText("1", { exact: true }).waitFor();
  assert.equal(await first.isChecked(), false);
  assert.equal(await page.getByText("Question 2", { exact: true }).count(), 0);

  const response = page.waitForResponse(/cursor=3/);
  pending.resolve();
  await (await response).finished();
  await more.click();
  await page.getByText("Question 4", { exact: true }).waitFor();
  assert.equal(await page.getByText("Question 3", { exact: true }).count(), 0);
});

test("snooze expiry refreshes All counts while a select-all continues along its existing cursors", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const now = Date.now();
  const deadline = new Date(now + 60_000).toISOString();
  await page.clock.install({ time: now });
  await page.addInitScript(() => { window.EventSource = class extends EventTarget { close() {} }; });

  let expired = false;
  const cursors = [];
  const pending = Promise.withResolvers();
  await routeApi(page, () => ({ count: expired ? 2 : 1, snoozeKey: expired ? "" : "first", nextSnooze: expired ? null : deadline }), async (cursor) => {
    if (cursor === null) return expired ? itemPage(10, "11", { needs: 2 }) : itemPage(1, "2", { needs: 1 });
    cursors.push(cursor);
    if (cursor === "3") await pending.promise;
    return itemPage(Number(cursor), cursor === "2" ? "3" : cursor === "3" ? "4" : null);
  });
  await page.goto(new URL("/items?q=is%3Aopen", url).href);
  const needs = page.getByRole("radio", { name: /^Needs you/ });
  await needs.getByText("1", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Show more" }).click();
  const second = page.getByRole("checkbox", { name: /#2$/ });
  await second.check();
  const started = page.waitForRequest(/cursor=3/);
  await page.getByRole("button", { name: "Select all in this result" }).click();
  await started;

  expired = true;
  await page.clock.fastForward(60_000);
  await needs.getByText("2", { exact: true }).waitFor();
  assert.equal(await second.isChecked(), true);
  pending.resolve();

  await page.getByText("4 selected", { exact: true }).waitFor();
  assert.equal(await page.getByRole("checkbox", { name: /#10$/ }).isChecked(), true);
  assert.equal(await page.getByRole("checkbox", { name: /#1$/ }).count(), 0);
  assert.deepEqual(cursors, ["2", "3", "4"]);
});
