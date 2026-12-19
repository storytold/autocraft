// The GitHub the instance works against: github.com, or a GitHub Enterprise Cloud tenant on its own subdomain of ghe.com
// (AUTOCRAFT_GITHUB_HOST=<subdomain>.ghe.com). Every web URL, API base, git remote, credential helper, archive download and
// noreply address of that GitHub comes from here, and gh is pointed at it with GH_HOST. GitHub Enterprise Server is not
// supported: its API lives under /api/v3 and gh reads its token from other variables.
//
// Public dependency sources (crates.io's git dependencies, npm's GitHub specifiers) stay on github.com whatever the host.
import { envVar } from "../env.ts";

export const DOTCOM = "github.com";
const TENANT = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com$/;

export class GithubHostError extends Error {
  constructor(message: string) { super(message); this.name = "GithubHostError"; }
}

/** A process with no environment of its own for the host (a build worker) takes it from its task; null: from the environment. */
let adopted: string | null = null;

/** `raw` as a host: lower case, without a scheme or trailing slash; github.com when empty. Throws GithubHostError for a host that is neither github.com nor a tenant. */
export function parseGithubHost(raw: string | undefined): string {
  const v = (raw ?? "").trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/+$/, "");
  if (!v || v === DOTCOM) return DOTCOM;
  if (TENANT.test(v)) return v;
  throw new GithubHostError(`AUTOCRAFT_GITHUB_HOST must be github.com or a GitHub Enterprise Cloud subdomain of ghe.com, not ${JSON.stringify(v.slice(0, 100))}; GitHub Enterprise Server is not supported`);
}

/** The instance's GitHub host. Throws GithubHostError when AUTOCRAFT_GITHUB_HOST names an unsupported one. */
export function githubHost(env: NodeJS.ProcessEnv = process.env): string {
  return adopted ?? parseGithubHost(envVar("GITHUB_HOST", env));
}

/** For a build worker: the host its coordinator sent with a task (absent: github.com). */
export function adoptGithubHost(host: string | undefined): void {
  adopted = parseGithubHost(host);
}

/** Test hook: back to the environment's host. */
export function resetAdoptedGithubHost(): void {
  adopted = null;
}

export const onDotcom = (): boolean => githubHost() === DOTCOM;
/** The host as an optional field, only when it is not github.com: what a coordinator sends a worker with its task and /api/me the dashboard. */
export const githubHostField = (): { githubHost?: string } => (onDotcom() ? {} : { githubHost: githubHost() });

/** `https://<host>`: the web pages, OAuth endpoints and git over HTTPS. */
export const githubWeb = (): string => `https://${githubHost()}`;
/** The REST API base (GraphQL is `<base>/graphql`). */
export const githubApi = (): string => `https://api.${githubHost()}`;
/** The anonymous archive downloads (`<base>/<owner>/<repo>/tar.gz/<ref>`). */
export const githubCodeload = (): string => `https://codeload.${githubHost()}`;
/** Raw file contents (`<base>/<owner>/<repo>/<ref>/<path>`). */
export const githubRaw = (): string => (onDotcom() ? "https://raw.githubusercontent.com" : `https://raw.${githubHost()}`);

/** `https://<host>/<owner>/<repo>.git`. */
export const repoGitUrl = (slug: string): string => `${githubWeb()}/${slug}.git`;
/** `https://<host>/<owner>/<repo>`. */
export const repoWebUrl = (slug: string): string => `${githubWeb()}/${slug}`;
/** An issue or pull request page. */
export const itemWebUrl = (slug: string, kind: "pr" | "issue" | null | undefined, number: number): string =>
  `${repoWebUrl(slug)}/${kind === "pr" ? "pull" : "issues"}/${number}`;

/** The domain of the private commit addresses GitHub gives accounts; every GHE.com tenant shares one. */
export const noreplyDomain = (): string => (onDotcom() ? "users.noreply.github.com" : "users.noreply.ghe.com");
/** An account's private commit address. */
export const noreplyEmail = (id: number | string, login: string): string => `${id}+${login}@${noreplyDomain()}`;

/** The host as a regular-expression fragment, for parsers of its URLs. */
export const hostPattern = (): string => githubHost().replace(/\./g, "\\.");
/** The web host and, on github.com, its www alias, as a regular-expression fragment. */
export const webHostPattern = (): string => (onDotcom() ? "(?:www\\.)?github\\.com" : hostPattern());
/** A pull request's page URL as gh prints it (`https://<host>/<owner>/<repo>/pull/<n>`), with the number as group 1. */
export const prUrlPattern = (): RegExp => new RegExp(String.raw`^https:\/\/${hostPattern()}\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/(\d+)$`);
/** Whether `host` (a URL's hostname) is the instance's GitHub web host. */
export const isWebHost = (host: string): boolean => {
  const h = host.toLowerCase();
  return h === githubHost() || (onDotcom() && h === "www.github.com");
};
/** The hosts that serve a repo's pages and files under `/<owner>/`: the web host (with www on github.com) and the raw host. */
export const ownContentHosts = (): string[] =>
  onDotcom() ? [DOTCOM, "www.github.com", "raw.githubusercontent.com"] : [githubHost(), `raw.${githubHost()}`];

/** The environment that points gh at the host: GH_HOST for a tenant, nothing for github.com (gh's default). */
export const ghHostEnv = (): Record<string, string> => (onDotcom() ? {} : { GH_HOST: githubHost() });

/**
 * Checks the configured host and points this process's gh children at it. Throws GithubHostError for an unsupported host, or
 * when GH_HOST names another one: gh would then read and write elsewhere than AutoCraft.
 */
export function applyGithubHost(env: NodeJS.ProcessEnv = process.env): string {
  const host = githubHost(env);
  const gh = env.GH_HOST?.trim().toLowerCase();
  if (gh && gh !== host) throw new GithubHostError(`GH_HOST is ${JSON.stringify(gh.slice(0, 100))} but AutoCraft's GitHub host is ${host}; set AUTOCRAFT_GITHUB_HOST and GH_HOST to the same host, or leave GH_HOST unset`);
  if (host !== DOTCOM) env.GH_HOST = host;
  return host;
}
