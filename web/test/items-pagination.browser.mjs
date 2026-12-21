// Run against non-mock Vite with node --test web/test/items-pagination.browser.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright-core");
const url = new URL("/items?q=is%3Aasked", process.env.AUTOCRAFT_WEB_URL ?? "http://127.0.0.1:5173");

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
  await page.route((u) => u.pathname.startsWith("/api/"), async (route) => {
    const request = new URL(route.request().url());
    switch (request.pathname) {
      case "/api/me": return route.fulfill({ json: { login: "reader", role: "maintainer", writeRepos: ["app"], runRepos: ["app"] } });
      case "/api/repos/owners": return route.fulfill({ json: { owners: {}, slugs: {}, home: null } });
      case "/api/repos": return route.fulfill({ json: ["app"] });
      case "/api/maintain/asked":
        return route.fulfill({ json: { count: 2, snoozeKey, nextSnooze: snoozeKey ? deadline : null } });
      case "/api/v2/items": {
        const number = Number(request.searchParams.get("cursor") ?? 1);
        if (number === 3) await pending.promise;
        const row = { item: { repo: "app", number }, kind: "issue", title: `Question ${number}`,
          label: "Needs answer", labels: [], people: {}, author: "reader", githubState: "open" };
        return route.fulfill({ json: { rows: [row], next: String(number + 1), counts: {}, presets: {}, unknown: [], repos: ["app"] } });
      }
      default: return route.fulfill({ status: 404, json: {} });
    }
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
