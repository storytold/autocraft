// Run against non-mock Vite with node --test web/test/items-pagination.browser.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright-core");
const url = new URL("/items?q=is%3Aasked", process.env.AUTOCRAFT_WEB_URL ?? "http://127.0.0.1:5173");

function itemPage(number, next, presets = {}) {
  const row = { item: { repo: "app", number }, kind: "issue", title: `Question ${number}`,
    label: "Needs answer", labels: [], people: {}, author: "reader", githubState: "open" };
  return { rows: [row], next, counts: {}, presets, unknown: [], repos: ["app"] };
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
    if (number === 3) await pending.promise;
    return itemPage(number, String(number + 1));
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
