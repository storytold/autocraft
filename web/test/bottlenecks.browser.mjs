// Run against the non-mock Vite app with node --test web/test/bottlenecks.browser.mjs.
// PLAYWRIGHT_MODULE can point to a Playwright installation outside this workspace.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright-core");
const url = new URL("/merge-train?view=bottlenecks", process.env.AUTOCRAFT_WEB_URL ?? "http://127.0.0.1:5173");
const repos = ["app", "lib"];
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME }); });
after(async () => { await browser?.close(); });

async function open(t, serveGraph) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget {
      constructor() {
        super();
        window.emitChange = (topics) => this.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ topics, seqs: {} }) }));
      }
      close() {}
    };
  });
  await page.addInitScript(() => {
    const json = Response.prototype.json;
    Response.prototype.json = async function () {
      const data = await json.call(this);
      if (this.headers.has("x-test-stale")) {
        // Give the query and React a chance to handle the decoded response before checking the DOM.
        requestAnimationFrame(() => requestAnimationFrame(() => { window.staleResponseConsumed = true; }));
      }
      return data;
    };
  });
  await page.route((url) => url.pathname.startsWith("/api/"), (route) => {
    const request = new URL(route.request().url());
    switch (request.pathname) {
      case "/api/me": return route.fulfill({ json: { login: "reader", role: "maintainer", auto: true, writeRepos: repos, runRepos: repos } });
      case "/api/repos/owners": return route.fulfill({ json: { owners: {}, slugs: {}, home: null } });
      case "/api/repos": return route.fulfill({ json: repos });
      case "/api/v2/bottlenecks": return serveGraph(route, request.searchParams.get("repo"));
      default: return route.fulfill({ status: 404, json: {} });
    }
  });
  return page;
}

const quietGraph = (quietGrantMs) => ({ repos, quietGrantMs, groups: [{
  id: "hold", kind: "hold", reason: "On hold", oldest: null, target: { repo: "lib", number: 2 },
  affected: [{ item: { repo: "app", number: 1 }, since: null, chain: [{ repo: "lib", number: 2 }] }],
}] });
const empty = { repos, quietGrantMs: null, groups: [] };

test("an initial size limit and a failed switch leave the affected repository filter usable", async (t) => {
  const page = await open(t, (route, repo) => repo === "app"
    ? route.fulfill({ json: quietGraph(null) })
    : route.fulfill({ status: 422, json: { error: "Too many waiting pull requests" } }));
  await page.goto(url.href);
  const select = page.getByRole("combobox", { name: "Affected repository" });
  const error = page.getByRole("alert").filter({ hasText: "Too many waiting pull requests" });
  await error.waitFor();
  await select.selectOption("app");
  await page.getByText("On hold · lib#2").waitFor();
  await select.selectOption("lib");
  await error.waitFor();
  await page.getByText("On hold · lib#2").waitFor({ state: "hidden" });
  await select.selectOption("");
  assert.equal(new URL(page.url()).searchParams.has("affected"), false);

  await page.getByRole("button", { name: "Repo", exact: true }).click();
  await page.getByRole("listbox", { name: "Repos" }).getByRole("option", { name: "lib", exact: true }).click();
  await page.waitForURL((next) => next.searchParams.get("repo") === "lib");
  assert.deepEqual(await select.locator("option").evaluateAll((options) => options.map((o) => o.value)), ["", "lib"]);
});

test("the affected repository filter uses the graph's repositories if the repository request fails", async (t) => {
  const page = await open(t, (route, repo) => route.fulfill({ json: repo === "lib" ? empty : quietGraph(null) }));
  await page.route("**/api/repos", (route) => route.fulfill({ status: 503, json: { error: "Repository list unavailable" } }));
  await page.goto(url.href);
  await page.getByText("On hold · lib#2").waitFor();
  const select = page.getByRole("combobox", { name: "Affected repository" });
  await select.selectOption("lib");
  await page.getByText("No merge bottlenecks recorded.").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("affected"), "lib");
});

test("a failed filter change keeps repository choices from the last successful graph", async (t) => {
  const page = await open(t, (route, repo) => repo === "lib"
    ? route.fulfill({ status: 503, json: { error: "Graph refresh failed" } })
    : route.fulfill({ json: quietGraph(null) }));
  await page.route("**/api/repos", (route) => route.fulfill({ status: 503, json: { error: "Repository list unavailable" } }));
  await page.goto(url.href);
  const row = page.getByText("On hold · lib#2");
  await row.waitFor();
  const select = page.getByRole("combobox", { name: "Affected repository" });
  await select.selectOption("lib");
  await page.getByRole("alert").filter({ hasText: "Graph refresh failed" }).waitFor();
  assert.equal(await row.count(), 0);
  assert.deepEqual(await select.locator("option").evaluateAll((options) => options.map((o) => o.value)), ["", ...repos]);
  await select.selectOption({ label: "All repos" });
  await row.waitFor();
});

test("failed security refreshes clear cached graph details and repository choices", async (t) => {
  let refresh = false;
  const page = await open(t, (route) => refresh
    ? route.fulfill({ status: 503, json: { error: "Graph refresh failed" } })
    : route.fulfill({ json: quietGraph(60_000) }));
  const repoPath = "**/api/repos";
  await page.route(repoPath, (route) => refresh
    ? route.fulfill({ status: 503, json: { error: "Repository list unavailable" } })
    : route.fulfill({ json: repos }));
  const firstRepos = page.waitForResponse(repoPath);
  const filteredUrl = new URL(url);
  filteredUrl.searchParams.set("affected", "app");
  await page.goto(filteredUrl.href);
  assert.equal((await firstRepos).status(), 200);
  const row = page.getByText("On hold · lib#2");
  await row.waitFor();
  const select = page.getByRole("combobox", { name: "Affected repository" });
  await select.getByRole("option", { name: "app", exact: true }).waitFor({ state: "attached" });

  refresh = true;
  const retriedRepos = page.waitForResponse(repoPath);
  await page.evaluate(() => window.emitChange(["security"]));
  assert.equal((await retriedRepos).status(), 503);
  await page.getByRole("alert").filter({ hasText: "Graph refresh failed" }).waitFor();
  assert.equal(await row.count(), 0);
  assert.deepEqual(await select.locator("option").allTextContents(), ["All repos", "Repository unavailable"]);
  await select.selectOption({ label: "All repos" });
  await page.waitForURL((next) => !next.searchParams.has("affected"));
  await select.locator("option[value=app]").waitFor({ state: "detached" });
  assert.deepEqual(await select.locator("option").allTextContents(), ["All repos"]);
});

test("a visibility reset replaces a pending repository list request", async (t) => {
  const page = await open(t, (route) => route.fulfill({ json: { ...empty, repos: ["app"] } }));
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  let reads = 0;
  await page.route("**/api/repos", async (route) => {
    if (++reads === 1) {
      await release.promise;
      return route.fulfill({ headers: { "x-test-stale": "1" }, json: repos });
    }
    return route.fulfill({ json: ["app"] });
  });
  const pending = page.waitForRequest("**/api/repos");
  await page.goto(url.href);
  await pending;
  await page.getByText("No merge bottlenecks recorded.").waitFor();
  const replacement = page.waitForResponse("**/api/repos");
  await page.evaluate(() => window.emitChange(["security"]));
  await replacement;
  release.resolve();
  await page.waitForFunction(() => window.staleResponseConsumed === true);
  const select = page.getByRole("combobox", { name: "Affected repository" });
  assert.deepEqual(await select.locator("option").evaluateAll((options) => options.map((o) => o.value)), ["", "app"]);
});

test("a permission downgrade refreshes past an earlier in-flight graph request", async (t) => {
  const release = Promise.withResolvers();
  let reads = 0;
  const page = await open(t, async (route) => {
    switch (++reads) {
      case 1: return route.fulfill({ json: quietGraph(60_000) });
      case 2:
        await release.promise;
        return route.fulfill({ headers: { "x-test-stale": "1" }, json: quietGraph(60_000) });
      default: return route.fulfill({ json: empty });
    }
  });
  t.after(() => release.resolve());
  await page.goto(url.href);
  await page.getByText("On hold · lib#2").waitFor();
  const path = "**/api/v2/bottlenecks";
  const started = page.waitForRequest(path);
  await page.evaluate(() => window.emitChange(["core"]));
  await started;
  await page.evaluate(() => {
    for (let i = 0; i < 5; i++) window.emitChange(["remote-room"]);
  });
  await page.getByText("No merge bottlenecks recorded.").waitFor();
  assert.equal(reads, 3, "the burst should share one replacement read");
  release.resolve();
  await page.waitForFunction(() => window.staleResponseConsumed === true);
  assert.equal(await page.getByText("On hold · lib#2").count(), 0);
});

test("a quiet graph expires without live events and stays hidden if the refresh fails", async (t) => {
  let reads = 0;
  const page = await open(t, (route) => ++reads === 1
    ? route.fulfill({ json: quietGraph(30_000) })
    : route.fulfill({ status: 503, json: { error: "Refresh failed" } }));
  await page.clock.install();
  await page.goto(url.href);
  const row = page.getByText("On hold · lib#2");
  await row.waitFor();
  await page.clock.fastForward(30_000);
  await page.getByRole("alert").filter({ hasText: "Refresh failed" }).waitFor();
  assert.equal(await row.count(), 0);
  await page.getByRole("combobox", { name: "Affected repository" }).waitFor();
});
