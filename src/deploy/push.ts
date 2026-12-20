// Validate accepted commits and push them from a dedicated operator process, never from the dashboard.
import type { Db } from "../db/index.ts";
import { loadAcceptedMainSha } from "../data/merge/index.ts";
import { envVar } from "../env.ts";
import { exec } from "../github/exec.ts";
import { Git, fixupDir } from "../github/git.ts";
import { isUnsent } from "../github/unsent.ts";
import { knownOwner } from "../owners.ts";

/** The repository this service deploys: its repo name in the tracked repos (`storytold/autocraft`). */
export const DEPLOY_REPO = "autocraft";
/** The branch whose pushes the production hook deploys (deploy/post-receive, AUTOCRAFT_BRANCH). */
export const DEPLOY_BRANCH = "main";
/** A full commit id: 40 hex digits, or 64 for SHA-256 repositories. */
export const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A deploy that is refused before anything is pushed; the message says why. */
export class DeployRefused extends Error {}
export type PushOutcome = "not-started" | "non-fast-forward" | "ref-updated" | "already-current" | "unconfirmed" | "hook-completed" | "hook-failed";

const PUSH_TIMEOUT_MS = 20 * 60_000;

/** Only SSH destinations are valid. Git's scp form permits absolute as well as home-relative paths. */
export function isSshRemote(remote: string): boolean {
  if (/\s|[\u0000-\u001f\u007f]/u.test(remote) || remote.startsWith("-")) return false;
  if (remote.startsWith("ssh://")) {
    try {
      const url = new URL(remote);
      return !!url.hostname && !url.hostname.startsWith("-") && !url.password && url.pathname.length > 1 && !url.search && !url.hash;
    } catch { return false; }
  }
  if (remote.includes("://")) return false;
  return /^(?:[\w.][\w.-]*@)?[\w.][\w.-]*:(?!:).+$/u.test(remote);
}

/** The production remote, a path or URL of the bare repo: AUTOCRAFT_DEPLOY_REMOTE. Null when unset or blank. */
export function deployRemote(env: NodeJS.ProcessEnv = process.env): string | null {
  return envVar("DEPLOY_REMOTE", env)?.trim() || null;
}

/** main's head as the merge train last accepted it (merge_repo_state.main_sha): what the service knows of main. Null when it knows none yet. */
export async function knownMainHead(db: Db): Promise<string | null> {
  return loadAcceptedMainSha(db, DEPLOY_REPO);
}

/** Resolve a specific, eligible source SHA before recording a request, and again before execution. */
export async function eligibleDeploy(db: Db, commit: string | null, git = new Git(exec, fixupDir(), DEPLOY_REPO)): Promise<{ sha: string; git: Git }> {
  const accepted = await knownMainHead(db);
  if (!accepted || !FULL_COMMIT.test(accepted)) throw new DeployRefused("the service does not know an accepted main commit yet");
  const sha = commit ?? accepted;
  if (!FULL_COMMIT.test(sha)) throw new DeployRefused("the requested commit must be a full commit id");
  const owner = knownOwner(DEPLOY_REPO);
  if (!owner) throw new DeployRefused(`the service does not track ${DEPLOY_REPO}, so it cannot fetch its commits`);
  if (!(await git.fetchCommit(owner, DEPLOY_REPO, accepted))) throw new DeployRefused("the accepted main commit is unavailable");
  if (sha !== accepted) {
    // Count back from the accepted tip, then resolve that first-parent position. Merely
    // checking ancestry would include the second-parent history of merged PRs.
    const distance = await git.git(["rev-list", "--first-parent", "--count", `${sha}..${accepted}`]);
    const steps = distance.stdout.trim();
    const onMain = distance.code === 0 && /^\d+$/.test(steps)
      && (await git.git(["rev-parse", "--verify", `${accepted}~${steps}`])).stdout.trim() === sha;
    if (!onMain) throw new DeployRefused("the requested commit is not on accepted main history");
  }
  return { sha, git };
}

/** Report the git ref separately from a healthy rollout: post-receive errors need not fail git. */
export async function pushDeploy(git: Git, sha: string, remote: string): Promise<PushOutcome> {
  if (!FULL_COMMIT.test(sha) || !isSshRemote(remote)) throw new DeployRefused("an eligible commit and an SSH remote are required");
  // No '+' in the refspec. '--porcelain' gives structured ref status without relying on remote stderr.
  const ref = `refs/heads/${DEPLOY_BRANCH}`;
  const r = await git.git(["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "--", remote, `${sha}:${ref}`], { timeoutMs: PUSH_TIMEOUT_MS, retryLocks: false }).catch((e: unknown) => {
    if (!isUnsent(e)) throw e;
    return { code: 1, stdout: "", stderr: "", sent: false as const, signal: undefined };
  });
  if (r.sent === false) return "not-started";
  if (r.signal) return "unconfirmed";
  for (const line of r.stdout.split(/\r?\n/)) {
    const [flag, refs, summary] = line.split("\t");
    if (refs?.split(":").at(-1) !== ref) continue;
    if (r.code === 1 && flag === "!" && /^\[rejected\] \(non-fast-forward\)$/u.test(summary ?? "")) return "non-fast-forward";
    if (r.code !== 0) continue;
    if (flag === "=") return "already-current";
    if (flag === " " || flag === "*") {
      // Legacy hooks and failures before hook.sh starts have no marker. Do not report arbitrary remote output.
      const markers = r.stderr.split(/\r?\n/).map((line) => line.replace(/^remote: /u, "").trimEnd());
      const completed = markers.includes(`AUTOCRAFT_DEPLOY_RESULT ${sha} completed`);
      const failed = markers.includes(`AUTOCRAFT_DEPLOY_RESULT ${sha} failed`);
      return completed === failed ? "ref-updated" : completed ? "hook-completed" : "hook-failed";
    }
  }
  return "unconfirmed";
}
