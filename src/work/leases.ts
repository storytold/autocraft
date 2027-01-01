// The worker tools' leases (MCP worker_claim, worker_heartbeat, worker_release, worker_submit, worker_status): phase 1 of the
// worker lanes (issue #2386), a shadow pilot. A work unit is one item, repo#number. Its holder is the newest lease of the unit
// while that lease is active and unexpired. Shadow: a claim takes no model call, a submission is stored as data for a person to
// read, and nothing is published (no GitHub write, no comment, no effect). The queries are in src/data/work/leases.ts.
//
// Each lease has an opaque secret, shown once and kept as a hash, and a fencing token: the lease's id, which only grows. A
// holder's calls must give the lease id and its secret, and the credential that claimed it. A lease ends only by its holder's
// release or submission, by the revocation of its credential or its login's removal (both in the same write), by its holder
// losing the operator or maintainer role (a demotion, ended at the holder's next call or by the next claim), or by expiry: an
// expired lease writes nothing when its holder calls, and the next claim of the unit ends it and takes the unit (a requeue),
// under a larger fencing token. So the old holder's later calls are refused.
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/index.ts";
import { sha256hex } from "../dash/server/crypto.ts";
import { HttpError } from "../dash/server/util.ts";
import { audit } from "../dash/audit.ts";
import { PATCH_MAX_BYTES, patchProblem } from "../worker/patch.ts";
import { shownRef, shownRepo } from "../owners.ts";
import { loadTrackedRepos, readConfig, REPO_SETTINGS, saveSettings, SETTINGS, settingKey, storedConfig } from "../data/control/index.ts";
import * as data from "../data/work/leases.ts";

/** How long a lease lasts after its holder's last call (a claim or a heartbeat). */
export const WORK_LEASE_MS = 15 * 60_000;
const DAY = 86_400_000;
export const PURPOSES = ["explore", "reproduce", "fix-draft", "test"] as const;
export type Purpose = (typeof PURPOSES)[number];
/** Refusals of a holder's call: `unknown` covers a wrong secret, another credential's lease, and a missing one alike. */
export type Refusal = "unknown" | "ended" | "expired";
export type Holder = { tokenId: number; login: string };
export type Unit = { repo: string; number: number };

const SECRET_PREFIX = "wkl_";
const UNIQUE_VIOLATION = /unique|23505/i;
const iso = (ms: number): string => new Date(ms).toISOString();
/** The unit as people see it: the repo as the app shows it, then its number. */
export const unitName = (u: Unit): string => shownRef(u.repo, u.number);

/** A lease's state as its holder sees it: an active lease past its expiry reads `expired`, though nothing has written that yet. */
export const effectiveState = (l: { state: string; expires_at: string }, nowMs: number): string =>
  l.state === "active" && Date.parse(l.expires_at) <= nowMs ? "expired" : l.state;

/**
 * Whether a credential still takes work: it exists and is unexpired with the work scope, and its login is still an operator or
 * maintainer. Read inside a write, so a change made since the caller's checks counts.
 */
async function takesWork(db: Db, tokenId: number, nowMs: number): Promise<boolean> {
  const cred = await data.liveWorkCredential(db, tokenId, nowMs);
  return !!cred && (cred.role === "operator" || cred.role === "maintainer");
}

/**
 * Takes the unit for `who`, unless a live lease holds it. An expired lease still marked active is ended first (the requeue), in the
 * same write; so is a live lease whose holder no longer takes work (demoted, or its credential gone), which ends `revoked`. Everything
 * a claim depends on is read in that same write, so a change made since the caller's checks counts: the operator's switch
 * (SETTINGS.workerClaims, `off`), the credential's eligibility (`ineligible`, see takesWork), and the repo's opt-in
 * (REPO_SETTINGS.workerLane, `lane-off`, off by default). Nothing is written when a claim is refused.
 */
export async function claimUnit(db: Db, who: Holder, unit: Unit, purpose: Purpose, nowMs = Date.now()): Promise<{ ok: true; lease: number; secret: string; expiresAt: string; requeued: boolean } | { ok: false; reason: "off" | "held" | "ineligible" | "lane-off" }> {
  const secret = `${SECRET_PREFIX}${randomBytes(32).toString("base64url")}`;
  const at = iso(nowMs);
  const ends = iso(nowMs + WORK_LEASE_MS);
  const name = unitName(unit);
  try {
    return await db.write(async () => {
      // The table, not a snapshot the request may hold: a switch or opt-in changed a moment ago counts (freshConfig's rule for a guard).
      const c = await storedConfig(db, [SETTINGS.workerClaims.name, settingKey(REPO_SETTINGS.workerLane.name, unit.repo)]);
      if (!c.workerClaims) return { ok: false as const, reason: "off" as const };
      if (!(await takesWork(db, who.tokenId, nowMs))) return { ok: false as const, reason: "ineligible" as const };
      if (!c.repo(unit.repo).workerLane) return { ok: false as const, reason: "lane-off" as const };
      const last = await data.latestLease(db, unit.repo, unit.number);
      let requeued = false;
      if (last?.state === "active") {
        const live = Date.parse(last.expires_at) > nowMs;
        if (live && (await takesWork(db, Number(last.token_id), nowMs))) return { ok: false as const, reason: "held" as const };
        if (live) {
          await data.revokeLease(db, last.id, nowMs, "holder no longer takes work");
          await audit(db, who.login, "worker-revoke", name, { lease: last.id, tokenId: Number(last.token_id), via: "mcp-worker" });
        } else {
          await data.expireLease(db, last.id, nowMs);
          await audit(db, who.login, "worker-expire", name, { lease: last.id, tokenId: Number(last.token_id), via: "mcp-worker" });
        }
        requeued = true;
      }
      const lease = await data.insertLease(db, { repo: unit.repo, number: unit.number, token_id: who.tokenId, login: who.login, purpose, secret_hash: sha256hex(secret), claimed_at: at, heartbeat_at: at, expires_at: ends });
      await audit(db, who.login, "worker-claim", name, { lease, tokenId: who.tokenId, purpose, requeued, via: "mcp-worker", shadow: true });
      return { ok: true as const, lease, secret, expiresAt: ends, requeued };
    });
  } catch (e) {
    // Two claims of one unit at once: the second insert meets the index of live leases.
    if (UNIQUE_VIOLATION.test(String((e as Error).message))) return { ok: false, reason: "held" };
    throw e;
  }
}

const sameHash = (a: string, b: string): boolean => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The live lease a call proves: its id, secret and credential all match, and it is active and unexpired. Reads only. */
async function holderOf(db: Db, who: Holder, lease: number, secret: string, nowMs: number): Promise<{ ok: true; row: data.LeaseRow } | { ok: false; reason: Refusal }> {
  const row = await data.leaseById(db, lease);
  if (!row || Number(row.token_id) !== who.tokenId || !sameHash(row.secret_hash, sha256hex(secret))) return { ok: false, reason: "unknown" };
  if (row.state !== "active") return { ok: false, reason: "ended" };
  if (Date.parse(row.expires_at) <= nowMs) return { ok: false, reason: "expired" };
  return { ok: true, row };
}

/**
 * A holder whose credential no longer takes work (demoted, or its login gone) loses the lease at its own call: it ends `revoked` in
 * the call's write, so the unit is free and the call is refused as ended.
 */
async function revokeOfNoWork(db: Db, who: Holder, row: data.LeaseRow, nowMs: number): Promise<void> {
  if (await data.revokeLease(db, Number(row.id), nowMs, "holder no longer takes work")) {
    await audit(db, who.login, "worker-revoke", unitName(row), { lease: Number(row.id), tokenId: who.tokenId, via: "mcp-worker", shadow: true });
  }
}

/** Moves the holder's expiry on and records its progress line. An expired lease is refused before anything is written. */
export async function heartbeat(db: Db, who: Holder, lease: number, secret: string, progress: string | null, nowMs = Date.now()): Promise<{ ok: true; expiresAt: string } | { ok: false; reason: Refusal }> {
  const found = await holderOf(db, who, lease, secret, nowMs);
  if (!found.ok) return found;
  const ends = iso(nowMs + WORK_LEASE_MS);
  const moved = await db.write(async () => {
    if (!(await takesWork(db, who.tokenId, nowMs))) {
      await revokeOfNoWork(db, who, found.row, nowMs);
      return false;
    }
    return await data.touchLease(db, lease, nowMs, ends, progress);
  });
  return moved ? { ok: true, expiresAt: ends } : { ok: false, reason: "ended" };
}

/** Gives the unit up. An expired lease is not written to: it is already over. */
export async function release(db: Db, who: Holder, lease: number, secret: string, reason: string, nowMs = Date.now()): Promise<{ ok: true } | { ok: false; reason: Refusal }> {
  const found = await holderOf(db, who, lease, secret, nowMs);
  if (!found.ok) return found;
  const done = await db.write(async () => {
    if (!(await takesWork(db, who.tokenId, nowMs))) {
      await revokeOfNoWork(db, who, found.row, nowMs);
      return false;
    }
    const ended = await data.endLease(db, lease, "released", reason, nowMs);
    if (ended) await audit(db, who.login, "worker-release", unitName(found.row), { lease, tokenId: who.tokenId, via: "mcp-worker", shadow: true });
    return ended;
  });
  return done ? { ok: true } : { ok: false, reason: "ended" };
}

/**
 * Stores what the holder submitted as data and ends the lease, in one write. Shadow: nothing is published from it. The patch is
 * checked the way a build task's patch is (src/worker/patch.ts): its size, and no symlinks, binary content or paths outside the tree.
 */
export async function submit(db: Db, who: Holder, lease: number, secret: string, input: { summary: string; patch: string | null }, nowMs = Date.now()): Promise<{ ok: true; submission: number } | { ok: false; reason: Refusal }> {
  if (input.patch !== null) {
    if (Buffer.byteLength(input.patch) > PATCH_MAX_BYTES) throw new HttpError(400, "patch is larger than 1 MiB; a larger change cannot be submitted");
    const problem = patchProblem(input.patch);
    if (problem) throw new HttpError(400, `patch refused: ${problem}`);
  }
  const found = await holderOf(db, who, lease, secret, nowMs);
  if (!found.ok) return found;
  const patchSha = input.patch === null ? null : sha256hex(input.patch);
  const id = await db.write(async () => {
    if (!(await takesWork(db, who.tokenId, nowMs))) {
      await revokeOfNoWork(db, who, found.row, nowMs);
      return null;
    }
    const ended = await data.endLease(db, lease, "submitted", "submitted", nowMs);
    if (!ended) return null;
    const submission = await data.insertSubmission(db, { lease_id: lease, token_id: who.tokenId, login: who.login, summary: input.summary, patch: input.patch, patch_sha256: patchSha, created_at: iso(nowMs) });
    await audit(db, who.login, "worker-submit", unitName(found.row), { lease, submission, tokenId: who.tokenId, patchBytes: input.patch === null ? 0 : Buffer.byteLength(input.patch), patchSha256: patchSha, via: "mcp-worker", shadow: true });
    return submission;
  });
  return id === null ? { ok: false, reason: "ended" } : { ok: true, submission: id };
}

/** Ends the active leases whose credential is gone. Run inside the write that removed the credential. */
export async function endLeasesOfGoneTokens(db: Db, nowMs = Date.now()): Promise<number> {
  const ended = await data.endLeasesOfGoneTokens(db, nowMs);
  for (const r of ended) await audit(db, r.login, "worker-revoke", unitName({ repo: r.repo, number: Number(r.number) }), { lease: r.id, tokenId: Number(r.token_id), via: "mcp-worker" });
  return ended.length;
}

/**
 * Sets whether a tracked repo is opted in to worker claims (REPO_SETTINGS.workerLane). Audited as `worker-lane-setting`; false when
 * nothing changed. Who may call it is the caller's to check (operators: src/dash/api/admin.ts).
 */
export async function setWorkerLane(db: Db, by: string, repo: string, on: boolean): Promise<boolean> {
  // The check and the write are one write: two opt-ins at once change it once, and the second reads it already on.
  return await db.write(async () => {
    if (!(await loadTrackedRepos(db, [repo])).has(repo)) throw new Error(`${shownRepo(repo)} is not tracked`);
    if ((await storedConfig(db, [settingKey(REPO_SETTINGS.workerLane.name, repo)])).repo(repo).workerLane === on) return false;
    await saveSettings(db, [{ key: REPO_SETTINGS.workerLane.name, repo, value: on ? "on" : null }], by, { action: "worker-lane-setting", target: repo, details: { lane: on ? "on" : "off" } });
    return true;
  });
}

/** The tracked repos opted in to worker claims, by name (read in one go; a repo that is no longer tracked is left out). */
export async function lanesOn(db: Db): Promise<string[]> {
  const tracked = [...(await loadTrackedRepos(db)).keys()].sort();
  if (!tracked.length) return [];
  const c = await readConfig(db, tracked.map((r) => settingKey(REPO_SETTINGS.workerLane.name, r)));
  return tracked.filter((r) => c.repo(r).workerLane);
}

/** The caller's own leases with their submissions, the switch, the opted-in repos, and the counts of the last day (no ids, no secrets). */
export async function statusOf(db: Db, who: Holder, nowMs = Date.now()) {
  const claims = (await readConfig(db, [SETTINGS.workerClaims.name])).workerClaims;
  const mine = await data.leasesOf(db, who.tokenId, 20);
  const subs = await data.submissionsOf(db, mine.map((l) => Number(l.id)));
  return {
    claims,
    lanes: (await lanesOn(db)).map((r) => shownRepo(r)),
    mine: mine.map((l) => ({
      lease: Number(l.id), unit: unitName({ repo: l.repo, number: Number(l.number) }), purpose: l.purpose, state: effectiveState(l, nowMs),
      expiresAt: l.expires_at, progress: l.progress, submissions: subs.filter((s) => Number(s.lease_id) === Number(l.id)).length,
    })),
    countsLastDay: await data.countsSince(db, nowMs - DAY),
  };
}
