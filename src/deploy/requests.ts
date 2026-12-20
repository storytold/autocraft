// Deployment request/attempt journal. Only the explicit operator CLI executes the push.
import { randomUUID } from "node:crypto";
import type { Db } from "../db/index.ts";
import { addAudit, listAudit } from "../data/control/index.ts";
import { DeployRefused, eligibleDeploy, FULL_COMMIT, isSshRemote, pushDeploy } from "./push.ts";

const ID = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/u;
const REQUEST = "deploy-request";
const START = "deploy-attempt";
const END = "deploy-result";
const target = (id: string) => `autocraft-deploy:${id}`;

export const deployMessage = {
  queued: "Request recorded; no push has started.",
  started: "Attempt recorded. Its outcome is not known; do not retry based on this status.",
  "not-started": "No push started.",
  "ref-updated": "Git reports that the production ref was updated. The rollout and health are not confirmed.",
  "hook-completed": "Git updated the production ref and the hook reported completion. Verify the running release separately.",
  "hook-failed": "Git updated the production ref, but the release hook reported failure. Inspect the deployment logs before trying again.",
  "already-current": "The production ref already pointed to this commit. Git did not run a new rollout.",
  unconfirmed: "Git did not confirm the outcome. The ref may have changed; verify the production ref and running release before trying again.",
  refused: "The commit no longer qualifies. No push started.",
} as const;
type State = keyof typeof deployMessage;

async function loadRequest(db: Db, id: string) {
  if (!ID.test(id)) throw new DeployRefused("a valid deployment request ID is required");
  const rows = await listAudit(db, { targets: [target(id)], actions: [REQUEST, START, END] });
  const req = rows.find((r) => r.action === REQUEST);
  const sha = req?.details?.commit;
  if (!req || typeof sha !== "string" || !FULL_COMMIT.test(sha)) throw new DeployRefused("deployment request not found");
  const end = rows.find((r) => r.action === END)?.details?.state;
  const attempted = rows.some((r) => r.action === START);
  const state: State = typeof end === "string" && Object.hasOwn(deployMessage, end) ? end as State : attempted ? "started" : "queued";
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

export async function executeDeploy(db: Db, id: string, remote: string): Promise<State> {
  if (!isSshRemote(remote)) throw new DeployRefused("the operator process needs a configured SSH deploy remote");
  // One atomic claim per ID, including if an operator mistakenly launches two copies. Never auto-retry a started attempt.
  const req = await db.write(async () => {
    const status = await loadRequest(db, id);
    if (status.state !== "queued") throw new DeployRefused("request was already attempted; inspect its status");
    await addAudit(db, [{ login: status.login, action: START, target: target(id), details: { commit: status.sha, via: "deploy-run" } }]);
    return status;
  });
  let state: State;
  try {
    const { git } = await eligibleDeploy(db, req.sha);
    state = await pushDeploy(git, req.sha, remote);
  } catch (e) {
    state = e instanceof DeployRefused ? "refused" : "unconfirmed";
  }
  await addAudit(db, [{ login: req.login, action: END, target: target(id), details: { commit: req.sha, state, via: "deploy-run" } }]);
  return state;
}
