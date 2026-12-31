// A repo's decision assignee (REPO_SETTINGS.decisionAssignee): a person every new decision of the repo is shown to, alone, instead of
// its normal assignees (questions.ts inboxOf). Off by default; clearing it restores the normal assignment. The person must pass the
// reassignment's eligibility test (write access and a role above viewer), with a permission confirmed within HOLD_MAX, when it is
// set and again when each decision is asked: a person without a current confirmation gets the normal assignment, recorded
// (`decision-autoassign-lapsed`), rather than a decision queued
// to someone who cannot answer it. Decisions already open do not move, except one the assignee alone is shown when they lose it: the
// sweep restores its normal inbox (questions.ts restoreLapsedDecisions, audited `decision-autoassign-restored`). Each auto-assignment is
// audited (`decision-autoassign`: the item, the decision, the person and the normal assignees), and a change of the setting is audited
// as `decision-assignee`.
import type { Db } from "../db/index.ts";
import { addAudit, listSettings, loadTrackedRepos, readConfig, REPO_SETTINGS, saveSettings, settingKey, storedConfig } from "../data/control/index.ts";
import { grantsWrite } from "../data/item/index.ts";
import { HOLD_MAX, loadAccess, loadPermissions, permKey, type PermKey } from "../data/access/index.ts";
import { answerOf } from "../permissions/model.ts";
import { shownRepo } from "../owners.ts";
import { t } from "../i18n/index.ts";
import type { ItemKey } from "./contract.ts";

export const AUTO_ASSIGN_AUDIT = "decision-autoassign";
export const AUTO_ASSIGN_LAPSED_AUDIT = "decision-autoassign-lapsed";
/** An open decision the assignee alone was shown, moved back to its normal inbox when they lost the access to answer it. */
export const AUTO_ASSIGN_RESTORED_AUDIT = "decision-autoassign-restored";
export const AUTO_ASSIGN_SET_AUDIT = "decision-assignee";

const def = REPO_SETTINGS.decisionAssignee;
const key = (repo: string): string => settingKey(def.name, repo);

/** The repo's decision assignee, or null for the normal assignment. */
export async function decisionAssigneeOf(db: Db, repo: string): Promise<string | null> {
  return (await readConfig(db, [key(repo)])).repo(repo).decisionAssignee;
}

/** The decision assignee of each repo that has one, by repo name (the repo settings read model). */
export async function decisionAssigneesOf(db: Db): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const r of await listSettings(db, { scope: "repo" })) {
    if (r.def !== def || r.repo === null) continue;
    const login = def.read(r.value ?? undefined);
    if (login) out.set(r.repo, login);
  }
  return out;
}

/** A stale positive answer is not sufficient to route a decision to a sole recipient, regardless of the user's access source. */
function currentWrite(users: Parameters<typeof grantsWrite>[0], perms: Parameters<typeof grantsWrite>[1], repo: string, login: string, now: number): boolean {
  return grantsWrite(users, perms, repo, login) && answerOf(perms.get(permKey(login, repo)), "act", { yesMs: HOLD_MAX, noMs: HOLD_MAX, now }) === "yes";
}

async function currentAssignee(db: Db, repo: string, login: string): Promise<string | null> {
  const [users, perms] = await Promise.all([loadAccess(db, [login]), loadPermissions(db, [{ login, repo }])]);
  return currentWrite(users, perms, repo, login, Date.now()) ? users.get(login.toLowerCase())!.login : null;
}

/**
 * The (login, repo) pairs, as permKey, whose login may no longer write to the repo. One wave of two statements (loadAccess and
 * loadPermissions, chunked by size), decided in memory by the same freshness and eligibility rule as assignment.
 */
export async function lapsedPairsOf(db: Db, pairs: readonly { login: string; repo: string }[]): Promise<Set<PermKey>> {
  const lapsed = new Set<PermKey>();
  if (!pairs.length) return lapsed;
  const [users, perms] = await Promise.all([loadAccess(db, [...new Set(pairs.map((p) => p.login))]), loadPermissions(db, pairs)]);
  const now = Date.now();
  for (const p of pairs) if (!currentWrite(users, perms, p.repo, p.login, now)) lapsed.add(permKey(p.login, p.repo));
  return lapsed;
}

/** The repos whose decision assignee may no longer answer (`assignees`: login by repo), so that their new decisions fall back to the normal assignees. */
export async function lapsedAssigneesOf(db: Db, assignees: ReadonlyMap<string, string>): Promise<Set<string>> {
  const lapsed = await lapsedPairsOf(db, [...assignees].map(([repo, login]) => ({ login, repo })));
  return new Set([...assignees].filter(([repo, login]) => lapsed.has(permKey(login, repo))).map(([repo]) => repo));
}

/**
 * Sets the repo's decision assignee to `login` (spelled as the access list has it), or clears it when `login` is null. The person
 * must pass the eligibility test now: refused otherwise, and nothing changes. Returns false when nothing changed. Audited.
 */
export async function setDecisionAssignee(db: Db, by: string, repo: string, login: string | null): Promise<boolean> {
  return await db.write(async () => {
    if (!(await loadTrackedRepos(db, [repo])).has(repo)) throw new Error(t("{repo} is not tracked", { repo: shownRepo(repo) }));
    const to = login === null ? null : await currentAssignee(db, repo, login);
    if (login !== null && !to) throw new Error(t("{login} may not answer for {repo}: they need write access and a role above viewer.", { login, repo }));
    // Read the committed setting inside the same write, bypassing any process or pass snapshot.
    const was = (await storedConfig(db, [key(repo)])).repo(repo).decisionAssignee;
    if (was === to) return false;
    await saveSettings(db, [{ key: def.name, repo, value: to }], by, { action: AUTO_ASSIGN_SET_AUDIT, target: repo, details: { to, was } });
    return true;
  });
}

/** How a new decision of a repo with a decision assignee is shown: `to` the assignee, or null when they may no longer answer. */
export type AutoAssign = { configured: string; to: string | null; normal: string[] };

/** The auto-assignment of a new decision on `repo`, or null when the repo has no decision assignee. `normal`: its normal inbox. */
export async function autoAssignOf(db: Db, repo: string, normal: string[]): Promise<AutoAssign | null> {
  const configured = await decisionAssigneeOf(db, repo);
  if (!configured) return null;
  return { configured, to: await currentAssignee(db, repo, configured), normal };
}

/** The actor of the auto-assignment's audit rows: the repo's decision assignee setting, not a person or the merge rule. */
export const AUTO_ASSIGN_ACTOR = "decision assignee";

/** Audits a new decision's auto-assignment, or its fallback, in the same write that opened the decision. */
export async function recordAutoAssign(db: Db, item: ItemKey, question: number, a: AutoAssign, at: string): Promise<void> {
  const target = `${item.repo}#${item.number}`;
  const row = a.to !== null
    ? { login: AUTO_ASSIGN_ACTOR, action: AUTO_ASSIGN_AUDIT, target, at, details: { item: target, question, to: a.to, normal: a.normal } }
    : { login: AUTO_ASSIGN_ACTOR, action: AUTO_ASSIGN_LAPSED_AUDIT, target, at, details: { item: target, question, configured: a.configured, normal: a.normal } };
  await addAudit(db, [row]);
}
