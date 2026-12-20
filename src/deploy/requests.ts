// Deployment request/attempt journal. Only the explicit operator CLI executes the push.
import { randomUUID } from "node:crypto";
import type { Git } from "../github/git.ts";
import type { Db } from "../db/index.ts";
import { addAudit, listAudit } from "../data/control/index.ts";
import { DeployRefused, eligibleDeploy, FULL_COMMIT, isSshRemote, pushDeploy } from "./push.ts";

const ID = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/u;
const REQUEST = "deploy-request";
const START = "deploy-attempt";
const END = "deploy-result";
const RECONCILED = "deploy-reconciled";
const target = (id: string) => `autocraft-deploy:${id}`;

export const deployMessage = {
  queued: "Request recorded; no push has started.",
  started: "Attempt recorded. Its outcome is not known; do not retry based on this status.",
  "not-started": "No push started.",
  "non-fast-forward": "Git rejected the target update as non-fast-forward. No ref update or rollout was initiated by this attempt.",
  "ref-updated": "Git reports that the production ref was updated. The rollout and health are not confirmed.",
  "hook-completed": "Git updated the production ref and the hook reported completion. Verify the running release separately.",
  "hook-failed": "Git updated the production ref, but the release hook reported failure. Inspect the deployment logs before trying again.",
  "already-current": "The production ref already pointed to this commit. Git did not run a new rollout.",
  unconfirmed: "Git did not confirm the outcome. The ref may have changed; verify the production ref, running release, and that the receiver has finished before reconciling.",
  reconciled: "An operator verified that the previous attempt and receiver settled. The original outcome is retained in the audit log; this request cannot be run again.",
  refused: "The commit no longer qualifies. No push started.",
} as const;
type State = keyof typeof deployMessage;

async function loadRequest(db: Db, id: string) {
  if (!ID.test(id)) throw new DeployRefused("a valid deployment request ID is required");
  const rows = await listAudit(db, { targets: [target(id)], actions: [REQUEST, START, END, RECONCILED] });
  const req = rows.find((r) => r.action === REQUEST);
  const sha = req?.details?.commit;
  if (!req || typeof sha !== "string" || !FULL_COMMIT.test(sha)) throw new DeployRefused("deployment request not found");
  const end = rows.find((r) => r.action === END)?.details?.state;
  const attempted = rows.some((r) => r.action === START);
  const state: State = rows.some((r) => r.action === RECONCILED) ? "reconciled" : typeof end === "string" && Object.hasOwn(deployMessage, end) ? end as State : attempted ? "started" : "queued";
  return { sha, login: req.login, state };
}

export async function queueDeploy(db: Db, login: string, commit: string | null): Promise<{ id: string; sha: string }> {
  const { sha } = await eligibleDeploy(db, commit);
  const id = randomUUID();
  await addAudit(db, [{ login, action: REQUEST, target: target(id), details: { commit: sha, via: "mcp" } }]);
  return { id, sha };
}

export async function deployStatus(db: Db, id: string): Promise<string> {
  const status = await loadRequest(db, id);
  return `${id} (${status.sha}): ${deployMessage[status.state]}`;
}

/** Unknown receiver outcomes remain a barrier across request IDs, not just retries of the same ID. */
const needsReconciliation = (state: unknown): boolean =>
  state === "started" || state === "unconfirmed" || state === "ref-updated";

export async function reconcileDeploy(db: Db, id: string): Promise<void> {
  await db.write(async () => {
    const current = await loadRequest(db, id);
    if (!needsReconciliation(current.state)) throw new DeployRefused("only an unresolved attempt can be reconciled");
    await addAudit(db, [{ login: current.login, action: RECONCILED, target: target(id),
      details: { commit: current.sha, previous: current.state, via: "deploy-reconcile", receiverSettled: true } }]);
  });
}

export async function executeDeploy(db: Db, id: string, remote: string, git: Git): Promise<State> {
  if (!isSshRemote(remote)) throw new DeployRefused("the operator process needs a configured SSH deploy remote");
  // One atomic claim per ID, including if an operator mistakenly launches two copies. Never auto-retry a started attempt.
  const req = await db.write(async () => {
    const status = await loadRequest(db, id);
    if (status.state !== "queued") throw new DeployRefused("request was already attempted; inspect its status");
    const attempts = new Map<string, unknown>();
    for (const row of await listAudit(db, { actions: [START, END, RECONCILED] })) {
      if (!row.target) continue;
      if (row.action === START) attempts.set(row.target, "started");
      if (row.action === END && attempts.get(row.target) !== "reconciled") attempts.set(row.target, row.details?.state ?? "unconfirmed");
      if (row.action === RECONCILED) attempts.set(row.target, "reconciled");
    }
    for (const [key, previous] of attempts) {
      if (needsReconciliation(previous)) throw new DeployRefused(`deployment ${key.slice("autocraft-deploy:".length)} has an unresolved receiver outcome; check the receiver before reconciling`);
    }
    await addAudit(db, [{ login: status.login, action: START, target: target(id), details: { commit: status.sha, via: "deploy-run" } }]);
    return status;
  });
  let state: State;
  try {
    await eligibleDeploy(db, req.sha, git);
    state = await pushDeploy(git, req.sha, remote);
  } catch (e) {
    state = e instanceof DeployRefused ? "refused" : "unconfirmed";
  }
  await addAudit(db, [{ login: req.login, action: END, target: target(id), details: { commit: req.sha, state, via: "deploy-run" } }]);
  return state;
}
