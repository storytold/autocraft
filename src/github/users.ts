import { AppError, call } from "./app.ts";
import { githubApi, onDotcom } from "./host.ts";
import { readToken } from "./read.ts";

/** A GitHub account as `/users/<login>` gives it: its id, its login as GitHub spells it, and its type (`User`, `Bot`, `Organization`). */
export type GithubUser = { id: number; login: string; type: string };

/**
 * The GitHub account of a login. github.com is read without authentication; a GitHub Enterprise Cloud tenant answers no
 * unauthenticated API request, so there the read identity's token goes along. Null when there is no such account; throws when GitHub
 * can't answer or a tenant's token is missing.
 */
export async function githubUser(login: string, base: string = githubApi(), tenantToken: () => Promise<string | null> = readToken): Promise<GithubUser | null> {
  const tenant = !onDotcom();
  const token = tenant ? await tenantToken() : null;
  if (tenant && !token) throw new AppError("no GitHub token to look up a user of the tenant with");
  try {
    const j = (await call(base, `/users/${encodeURIComponent(login)}`, token)) as { id?: unknown; login?: unknown; type?: unknown };
    if (typeof j.id !== "number") throw new AppError("GitHub gave no user id");
    return { id: j.id, login: typeof j.login === "string" ? j.login : login, type: typeof j.type === "string" ? j.type : "" };
  } catch (e) {
    if (e instanceof AppError && e.status === 404) return null;
    throw e;
  }
}

/** The numeric id of a GitHub user, read as githubUser reads it. Null when there is no such user. */
export async function githubUserId(login: string, base?: string, tenantToken?: () => Promise<string | null>): Promise<number | null> {
  return (await githubUser(login, base, tenantToken))?.id ?? null;
}
