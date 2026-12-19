import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { afterEach, describe, test } from "node:test";
import { GithubHostError, adoptGithubHost, applyGithubHost, githubApi, parseGithubHost, prUrlPattern, resetAdoptedGithubHost } from "../src/github/host.ts";
import { appChildEnv, identityGitArgs } from "../src/github/install-token.ts";
import { GitHubProvider } from "../src/dash/server/provider.ts";
import { loadOwners } from "../src/owners.ts";
import { resolveGate } from "../src/worker/gate.ts";
import { githubUserId } from "../src/github/users.ts";
import { refsIn } from "../src/commands/read.ts";
import { readPrs } from "../web/src/lib/pastedPrs.ts";
import { setGithubHost } from "../web/src/lib/links.ts";
import { parseRefs } from "../src/discord/refs.ts";
import { EXTERNAL_LINK_REASON, sensitiveReasons } from "../src/core/sensitive.ts";

const TENANT = "octocorp.ghe.com";
const onTenant = (): void => { process.env.AUTOCRAFT_GITHUB_HOST = TENANT; };
afterEach(() => { delete process.env.AUTOCRAFT_GITHUB_HOST; resetAdoptedGithubHost(); setGithubHost(undefined); });

describe("GitHub host setting", () => {
  test("takes a ghe.com tenant however it is written and refuses every other host", () => {
    assert.equal(parseGithubHost(` https://OctoCorp.ghe.com/ `), TENANT);
    assert.equal(parseGithubHost(undefined), parseGithubHost("github.com"));
    for (const bad of ["github.example.com", "ghe.com", "a.b.ghe.com", "octocorp.ghe.com.example", "-x.ghe.com", "octocorp.ghe.com/api/v3"]) {
      assert.throws(() => parseGithubHost(bad), GithubHostError, bad);
    }
  });

  test("points gh at the tenant at startup and refuses a GH_HOST that names another host", () => {
    const env: NodeJS.ProcessEnv = { AUTOCRAFT_GITHUB_HOST: TENANT };
    applyGithubHost(env);
    assert.equal(env.GH_HOST, TENANT);
    assert.throws(() => applyGithubHost({ AUTOCRAFT_GITHUB_HOST: TENANT, GH_HOST: "github.com" }), GithubHostError);
    const dotcom: NodeJS.ProcessEnv = {};
    applyGithubHost(dotcom);
    assert.equal(dotcom.GH_HOST, undefined);
  });

  test("a worker takes the host its task names, and refuses one that is not supported", () => {
    adoptGithubHost(TENANT);
    assert.ok(githubApi().endsWith(TENANT));
    assert.throws(() => adoptGithubHost("github.example.com"), GithubHostError);
  });
});

describe("app identity on a tenant", () => {
  const token = `ghs_${"Tn7".repeat(12)}`;
  const fill = (host: string, env: Record<string, string>) =>
    spawnSync("git", ["-c", "core.fsmonitor=false", ...identityGitArgs({ kind: "app", token }), "credential", "fill"], {
      env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" }, input: `protocol=https\nhost=${host}\n\n`, encoding: "utf8",
    });

  test("gh children are pointed at the tenant", () => {
    onTenant();
    assert.equal(appChildEnv(token, { PATH: "/usr/bin" }).GH_HOST, TENANT);
    process.env.AUTOCRAFT_GITHUB_HOST = "github.com";
    assert.equal(appChildEnv(token, { PATH: "/usr/bin" }).GH_HOST, undefined);
  });

  test("git gets the installation token for the tenant and never for github.com", () => {
    onTenant();
    const env = appChildEnv(token, { PATH: process.env.PATH ?? "" });
    const own = fill(TENANT, env);
    assert.equal(own.status, 0, own.stderr);
    assert.match(own.stdout, new RegExp(`^password=${token}$`, "m"));
    assert.ok(!fill("github.com", env).stdout.includes(token));
  });
});

describe("user lookup", () => {
  test("carries the read identity's token on a tenant, fails without one, and stays anonymous on github.com", async (t) => {
    const sent: (string | null)[] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ id: 7 });
    });
    onTenant();
    assert.equal(await githubUserId("jane", undefined, async () => "tenant-token"), 7);
    assert.match(sent.pop() ?? "", /tenant-token/);
    await assert.rejects(githubUserId("jane", undefined, async () => null));
    assert.equal(sent.length, 0);
    process.env.AUTOCRAFT_GITHUB_HOST = "github.com";
    assert.equal(await githubUserId("jane", undefined, async () => "tenant-token"), 7);
    assert.deepEqual(sent, [null]);
  });
});

describe("sign-in permissions on a tenant", () => {
  test("every page of the user's repos is read", async (t) => {
    loadOwners(() => ({ rows: [{ name: "widgets", owner: "acme" }], home: null }));
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const second = new URL(url).searchParams.get("page") === "2";
      const next = `<https://api.${TENANT}/user/repos?page=2>; rel="next"`;
      return Response.json([{ full_name: `acme/${second ? "widgets" : "other"}`, permissions: { push: true } }], { headers: second ? {} : { link: next } });
    });
    onTenant();
    const p = await new GitHubProvider("id", "secret").permissions("token", ["widgets"], new Set());
    assert.ok(p !== "unauthorized");
    assert.equal(p.get("widgets"), "write");
  });
});

describe("build gate on a tenant", () => {
  test("is not looked up, so a build does not depend on an answer to a request without a token", async () => {
    const asked: string[] = [];
    const get = (async (url: string) => { asked.push(url); throw new Error("timed out"); }) as unknown as typeof fetch;
    const resolve = () => resolveGate("widgets", "a".repeat(40), (r) => `acme/${r}`, { workflow: "acme/ci/.github/workflows/gate.yml", checkouts: [] }, get);
    await assert.rejects(resolve());
    assert.equal(asked.length, 1);
    onTenant();
    assert.equal(await resolve(), null);
    assert.equal(asked.length, 1);
  });
});

describe("links on a tenant", () => {
  const repos = [{ owner: "acme", name: "widgets" }];

  test("item and pull request URLs are read on the tenant, and github.com ones are not", () => {
    onTenant();
    assert.deepEqual(parseRefs(`see https://${TENANT}/acme/widgets/pull/12`, repos), [{ repo: "widgets", number: 12 }]);
    assert.deepEqual(parseRefs("see https://github.com/acme/widgets/pull/12", repos), []);
    assert.ok(prUrlPattern().test(`https://${TENANT}/acme/widgets/pull/3`));
    assert.ok(!prUrlPattern().test("https://github.com/acme/widgets/pull/3"));
  });

  test("a command's and a pasted link is read on the host itself, not in a longer host name or another URL's path or query", () => {
    const owner = (): string => "acme";
    for (const host of [TENANT, "github.com"]) {
      process.env.AUTOCRAFT_GITHUB_HOST = host;
      setGithubHost(host);
      const page = `${host}/acme/widgets/pull/12`;
      for (const own of [`https://${page}`, page, `(https://${page})`, `[the fix](https://${page})`, `<https://${page}>`, `https://outside.example/a,https://${page}`, `'https://outside.example/a','https://${page}'`, `'https://outside.example/a','${page}'`]) {
        assert.equal(refsIn(`merge ${own}`).length, 1, own);
        assert.equal(readPrs(own, ["widgets"], owner).prs.length, 1, own);
      }
      for (const other of [`https://not${page}`, ...["", "?u=", "?u=(", "?u=https://", "#", "#https://", "[", "x:"].map((at) => `https://outside.example/${at}${page}`), `https://outside.example/?u=(${page})`, `https://outside.example/?u='${page}'`]) {
        assert.deepEqual(refsIn(`merge ${other}`), [], other);
        assert.deepEqual(readPrs(other, ["widgets"], owner).prs, [], other);
      }
      // The paste box takes a list and splits it at commas first; a command reads the URL whole.
      for (const other of [`https://outside.example/?u=a,${page}`, `https://outside.example/?u='a','${page}'`, `'https://outside.example/?u=a,${page}'`, `'https://outside.example/?u='a','${page}'`]) {
        assert.deepEqual(refsIn(`merge ${other}`), [], other);
      }
    }
    assert.equal(refsIn(`https://github.com/acme/widgets/pull/12,https://github.com/acme/widgets/issues/13`).length, 2);
    for (const sep of [",", ";", "','"]) {
      assert.deepEqual(refsIn(`merge https://github.com/acme/widgets/pull/12${sep}github.com/acme/widgets/pull/13`).map((r) => r.number), [12, 13], sep);
    }
    assert.equal(refsIn("merge https://www.github.com/acme/widgets/pull/12").length, 1);
  });

  test("a docs link to github.com counts as third-party on a tenant, one to the tenant's own org does not", () => {
    const docs = (url: string) => `diff --git a/docs/a.md b/docs/a.md\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1,0 +1,1 @@\n+[x](${url})\n`;
    onTenant();
    assert.ok(!sensitiveReasons(docs(`https://${TENANT}/acme/widgets`), "acme").includes(EXTERNAL_LINK_REASON));
    assert.ok(sensitiveReasons(docs("https://github.com/acme/widgets"), "acme").includes(EXTERNAL_LINK_REASON));
    process.env.AUTOCRAFT_GITHUB_HOST = "github.com";
    assert.ok(!sensitiveReasons(docs("https://github.com/acme/widgets"), "acme").includes(EXTERNAL_LINK_REASON));
  });
});
