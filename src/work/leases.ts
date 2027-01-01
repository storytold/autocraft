// The worker tools' leases (MCP worker_claim, worker_heartbeat, worker_release, worker_submit, worker_status): phase 1 of the
// worker lanes (issue #2386), a shadow pilot. A work unit is one item, repo#number. Its holder is the newest lease of the unit
// while that lease is active and unexpired. Shadow: a claim takes no model call, a submission is stored as data for a person to
// read, and nothing is published (no GitHub write, no comment, no effect). The queries are in src/data/work/leases.ts.
//
// Each lease has an opaque secret, shown once and kept as a hash, and a fencing token: the lease's id, which only grows. A
// holder's calls must give the lease id and its secret, and the credential that claimed it. A lease ends only by its holder's
// release or submission, by the revocation of its credential or its login's removal (both in the same write), by its holder
// losing the operator or maintainer role (a demotion, ended at the holder's next call or by the next claim), by its unit losing
// its standing (below), or by expiry: an expired lease writes nothing when its holder calls, and the next claim of the unit ends
// it and takes the unit (a requeue), under a larger fencing token. So the old holder's later calls are refused.
//
// Admission. A claim is admitted on what admission reads (Snapshot, one read wave): the repo's tracking, the item (kind, state and
// head), the login's role and, for a maintainer, its stored permission on the repo (level, the operator's lowering, when GitHub
// confirmed it). An operator's authority is its role alone: it holds every repo's permission (src/dash/repo-access.ts `may`), so
// its stored grant is not read. The caller's live write check runs between that snapshot and the claim's write, once, for a
// maintainer. The gate reads the role from the snapshot, so a role read before the snapshot does not decide. The write re-reads
// everything and refuses any change in the role, or for a maintainer in the level or the lowering. Then it checks a maintainer's
// grant as it stands: write, not lowered, and confirmed within PERM_READ_TTL at the write's own clock. The confirmation time is
// not compared with the snapshot's, so a live re-read of the same level does not refuse a claim. A PR must have a valid head (a
// git object id of exactly 40 or 64 hex digits) to be claimed at all.
//
// Heads and loss. A lease binds the item's kind and head as they were claimed. It keeps its unit only while `lostBy` finds no
// loss: the item is still the one claimed (same kind and head, and not gone), still OPEN, the repo is still tracked, and the
// holder still has its authority, which for a maintainer is a write grant GitHub confirmed within PERM_READ_TTL at the write's
// own clock (so a grant that ages out is not renewed by a heartbeat). A lease with no identity (kind NULL, from before the
// identity columns) keeps nothing. Once a
// lease loses its unit, its holder's heartbeat is refused and the lease ends `revoked`, with the loss as its reason; a submit is
// stored as `stale-head`, apart from current results, for a person to read; and a claim takes the unit over at once, without
// waiting for the lease's expiry.
//
// Bounded-cache policy. A claim given no live check (no admission) decides write from the stored grant alone, and counts it only
// while GitHub confirmed it within PERM_READ_TTL: checked before the write and again inside it. An operator's lowering ends it at
// once. The MCP route always gives a live check (src/dash/mcp/work.ts), which answers from the dashboard's own cache: a write
// answer is trusted for PERM_WRITE_TTL at most (src/remote/permission.ts freshPermissions), and a lowering is seen at once.
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/index.ts";
import { sha256hex } from "../dash/server/crypto.ts";
import { HttpError } from "../dash/server/util.ts";
import { audit } from "../dash/audit.ts";
import { PATCH_MAX_BYTES, patchProblem } from "../worker/patch.ts";
import { shownRef, shownRepo } from "../owners.ts";
import { addAudit, loadTrackedRepos, readConfig, REPO_SETTINGS, saveSettings, SETTINGS, settingKey, storedConfig } from "../data/control/index.ts";
import { PERM_READ_TTL } from "../data/access/index.ts";
import * as data from "../data/work/index.ts";
import { levelOfGithub } from "../permissions/github-words.ts";
import { loweredBelow } from "../permissions/model.ts";

/** How long a lease lasts after its holder's last call (a claim or a heartbeat). */
export const WORK_LEASE_MS = 15 * 60_000;
const DAY = 86_400_000;
export const PURPOSES = ["explore", "reproduce", "fix-draft", "test"] as const;
export type Purpose = (typeof PURPOSES)[number];
/**
 * Refusals of a holder's call: `unknown` covers a wrong secret, another credential's lease, and a missing one alike. `head-moved`:
 * the item's head or kind moved since the lease was claimed. `lost`: the lease lost its unit for another reason (lostBy: closed,
 * its repo untracked, its holder's authority withdrawn or its grant unconfirmed, or no identity). In both, the lease has ended (revoked) in that call's write.
 */
export type Refusal = "unknown" | "ended" | "expired" | "head-moved" | "lost";
/** Why a lease no longer holds its unit (lostBy). `permission expired`: a maintainer's write grant was not confirmed by GitHub within PERM_READ_TTL. */
export type Lost = "item moved" | "item closed" | "repo untracked" | "permission withdrawn" | "permission expired" | "no identity";
export type Holder = { tokenId: number; login: string };
export type Unit = { repo: string; number: number };
/**
 * The clock a lease call reads. A call reads it twice: once when it begins (the early refusal, and the admission's grant age), and
 * once inside its write, which is the one authoritative clock for that call: every lease check, mutation and new expiry in the write
 * uses it, so a call that began before a lease's expiry and commits after it is refused as expired, and a claim that began while the
 * holder was live takes over once the lease has expired at its commit. Injected, so a test can set both readings.
 */
export type Clock = () => number;
/** Why a claim is refused. Nothing is written for any of them. */
export type ClaimRefusal = "off" | "held" | "ineligible" | "lane-off" | "no-write" | "permission-expired" | "untracked" | "no-item" | "closed" | "item-changed" | "head-moved" | "no-head" | "permission-changed";
/**
 * What admission reads, all in one read wave (snapshotUnit): whether the unit's repo is tracked, the unit's item (kind, state, head),
 * the login's stored permission on the repo (level, the operator's lowering, and when GitHub confirmed it), and the login's role.
 */
export type Snapshot = { tracked: boolean; item: data.ItemRowState | null; perm: data.PermissionRow; role: string | null };
/**
 * A claim's admission: `writable` is the caller's write check (for a maintainer; an operator's is its role), and `snap` the snapshot
 * the caller took before that check. The write re-reads everything and refuses on any difference, so it fails closed.
 */
export type Admission = { writable: boolean; snap: Snapshot };

const SECRET_PREFIX = "wkl_";
const UNIQUE_VIOLATION = /unique|23505/i;
/** A PR's head: a git object id, SHA-1 (40 hex digits) or SHA-256 (64), exactly (as src/build/clone-repair.ts reads them in a listing). */
const HEAD_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const iso = (ms: number): string => new Date(ms).toISOString();
/** The unit as people see it: the repo as the app shows it, then its number. */
export const unitName = (u: Unit): string => shownRef(u.repo, u.number);

/** A lease's state as its holder sees it: an active lease past its expiry reads `expired`, though nothing has written that yet. */
export const effectiveState = (l: { state: string; expires_at: string }, nowMs: number): string =>
  l.state === "active" && Date.parse(l.expires_at) <= nowMs ? "expired" : l.state;

/** Whether GitHub confirmed a stored grant within PERM_READ_TTL of `nowMs`. */
const confirmedWithin = (checkedAt: string | null, nowMs: number): boolean => !!checkedAt && nowMs - Date.parse(checkedAt) < PERM_READ_TTL;

/** The stored grant is write, and no operator lowered it below write. */
const effectiveWrite = (perm: data.PermissionRow): boolean => perm.permission !== null && levelOfGithub(perm.permission) === "write" && !loweredBelow(perm.lowered, "act");

/**
 * Whether a login may claim on the snapshot, by the stored state alone (no live check): an operator by its role; a maintainer by a
 * write grant that is not lowered and was confirmed within PERM_READ_TTL at `nowMs`.
 */
const grantHeld = (snap: Snapshot, nowMs: number): boolean =>
  snap.role === "operator" || (snap.role === "maintainer" && effectiveWrite(snap.perm) && confirmedWithin(snap.perm.checked_at, nowMs));

/**
 * Why a lease no longer holds its unit, as `snap` reads it at `nowMs` (null while it holds): no identity (kind NULL, from before the
 * identity columns); its item is gone, of another kind or another head (`item moved`); its item is closed (`item closed`); its repo is
 * no longer tracked; its holder's authority is withdrawn (an operator's role, or a maintainer's write grant that is no longer
 * effective: `permission withdrawn`); or a maintainer's write grant GitHub confirmed longer ago than PERM_READ_TTL (`permission
 * expired`). A grant's age is its confirmation time against `nowMs`, so pass the write's own clock. Reads only.
 */
export function lostBy(lease: { kind: string | null; head_oid: string | null }, snap: Snapshot, nowMs: number): Lost | null {
  if (lease.kind === null) return "no identity";
  if (snap.item === null || snap.item.kind !== lease.kind || snap.item.head_oid !== lease.head_oid) return "item moved";
  if (snap.item.state !== "OPEN") return "item closed";
  if (!snap.tracked) return "repo untracked";
  if (snap.role === "operator") return null;
  if (snap.role === "maintainer" && effectiveWrite(snap.perm)) return confirmedWithin(snap.perm.checked_at, nowMs) ? null : "permission expired";
  return "permission withdrawn";
}

/**
 * Whether a write finds the authority a claim was admitted on: the role, and for a maintainer the stored level and the operator's
 * lowering. The confirmation time is left out on purpose (see the header). An operator's authority is its role alone.
 */
const sameAuthority = (a: Snapshot, b: Snapshot): boolean =>
  a.role === b.role && (a.role !== "maintainer" || (a.perm.permission === b.perm.permission && a.perm.lowered === b.perm.lowered));

/**
 * Whether the credential still takes work: it exists and is unexpired with the work scope, and its login is still an operator or
 * maintainer. Read inside a write, so a change made since the caller's checks counts.
 */
async function takesWork(db: Db, tokenId: number, nowMs: number): Promise<boolean> {
  const cred = await data.liveWorkCredential(db, tokenId, nowMs);
  return !!cred && (cred.role === "operator" || cred.role === "maintainer");
}

/** What admission reads of a unit and its login, in one read wave (db.together): one picture of the repo, item, grant and role. Reads only. */
export async function snapshotUnit(db: Db, login: string, unit: Unit): Promise<Snapshot> {
  const [tracked, item, perm, role] = await db.together(() => Promise.all([
    loadTrackedRepos(db, [unit.repo]).then((m) => m.has(unit.repo)),
    data.itemOf(db, unit.repo, unit.number),
    data.permissionOf(db, login, unit.repo),
    data.roleOf(db, login),
  ]));
  return { tracked, item, perm, role };
}

/**
 * A claim's admission when the caller gives none: no live check, so the stored state decides (grantHeld, at `nowMs`). The snapshot
 * is the one the write is checked against.
 */
async function storedAdmission(db: Db, who: Holder, unit: Unit, nowMs: number): Promise<Admission> {
  const snap = await snapshotUnit(db, who.login, unit);
  return { writable: grantHeld(snap, nowMs), snap };
}

/**
 * Takes the unit for `who`, unless a live lease holds it. A lease ends first, in the same write, when it holds nothing: an expired one
 * (the requeue), a live one whose holder no longer takes work (demoted, or its credential gone; `revoked`), or a live or expired one
 * that has lost its unit (`revoked`, see lostBy). Everything a claim depends on is read in that same write: the operator's switch
 * (SETTINGS.workerClaims, `off`), the credential's eligibility (`ineligible`, see takesWork), the repo's opt-in (REPO_SETTINGS.workerLane,
 * `lane-off`, off by default), and admission: the role the caller read, the repo still tracked, the authority unchanged since the
 * snapshot, a maintainer's grant still write, unlowered and confirmed within PERM_READ_TTL at the write's own clock, the item open,
 * present and at the head the snapshot saw, and a PR at a valid head. The lease stores the item's kind and head, so the fencing
 * identity is the exact item that was admitted. Nothing is written when a claim is refused.
 */
export async function claimUnit(db: Db, who: Holder, unit: Unit, purpose: Purpose, clock: Clock = Date.now, admission?: Admission): Promise<{ ok: true; lease: number; secret: string; expiresAt: string; requeued: boolean; head: string | null } | { ok: false; reason: ClaimRefusal }> {
  const secret = `${SECRET_PREFIX}${randomBytes(32).toString("base64url")}`;
  const name = unitName(unit);
  // Read before the write, so a change made while the caller checked its write access is seen inside the write.
  const began = clock();
  const pre = admission ?? await storedAdmission(db, who, unit, began);
  try {
    return await db.write(async () => {
      // The write's own clock, read inside the lock: the one clock for every check, the takeover and the new lease's expiry below.
      const committed = clock();
      const at = iso(committed);
      const ends = iso(committed + WORK_LEASE_MS);
      // The table, not a snapshot the request may hold: a switch or opt-in changed a moment ago counts (freshConfig's rule for a guard).
      const c = await storedConfig(db, [SETTINGS.workerClaims.name, settingKey(REPO_SETTINGS.workerLane.name, unit.repo)]);
      if (!c.workerClaims) return { ok: false as const, reason: "off" as const };
      if (!(await takesWork(db, who.tokenId, committed))) return { ok: false as const, reason: "ineligible" as const };
      if (!c.repo(unit.repo).workerLane) return { ok: false as const, reason: "lane-off" as const };
      if (!pre.writable) return { ok: false as const, reason: "no-write" as const };
      const now = await snapshotUnit(db, who.login, unit);
      if (!now.tracked) return { ok: false as const, reason: "untracked" as const };
      if (!sameAuthority(pre.snap, now)) return { ok: false as const, reason: "permission-changed" as const };
      if (now.role === "maintainer") {
        // A maintainer's grant as it stands in this write: still write and unlowered, and still confirmed within the read window.
        if (!effectiveWrite(now.perm)) return { ok: false as const, reason: "no-write" as const };
        if (!confirmedWithin(now.perm.checked_at, committed)) return { ok: false as const, reason: "permission-expired" as const };
      }
      if (!now.item) return { ok: false as const, reason: "no-item" as const };
      if (now.item.state !== "OPEN") return { ok: false as const, reason: "closed" as const };
      if (!pre.snap.item || pre.snap.item.kind !== now.item.kind) return { ok: false as const, reason: "item-changed" as const };
      if (pre.snap.item.head_oid !== now.item.head_oid) return { ok: false as const, reason: "head-moved" as const };
      if (now.item.kind === "pr" && !(now.item.head_oid !== null && HEAD_OID.test(now.item.head_oid))) return { ok: false as const, reason: "no-head" as const };
      const last = await data.latestLease(db, unit.repo, unit.number);
      let requeued = false;
      if (last?.state === "active") {
        const live = Date.parse(last.expires_at) > committed;
        const lost = lostBy(last, await snapshotUnit(db, last.login, unit), committed);
        if (!lost && live && (await takesWork(db, Number(last.token_id), committed))) return { ok: false as const, reason: "held" as const };
        if (lost) {
          await data.revokeLease(db, last.id, committed, lost);
          await audit(db, who.login, "worker-revoke", name, { lease: last.id, tokenId: Number(last.token_id), via: "mcp-worker", reason: lost, head: last.head_oid, nowHead: now.item.head_oid });
        } else if (live) {
          await data.revokeLease(db, last.id, committed, "holder no longer takes work");
          await audit(db, who.login, "worker-revoke", name, { lease: last.id, tokenId: Number(last.token_id), via: "mcp-worker" });
        } else {
          await data.expireLease(db, last.id, committed);
          await audit(db, who.login, "worker-expire", name, { lease: last.id, tokenId: Number(last.token_id), via: "mcp-worker" });
        }
        requeued = true;
      }
      const head = now.item.head_oid;
      const lease = await data.insertLease(db, { repo: unit.repo, number: unit.number, token_id: who.tokenId, login: who.login, purpose, secret_hash: sha256hex(secret), claimed_at: at, heartbeat_at: at, expires_at: ends, kind: now.item.kind, head_oid: head });
      await audit(db, who.login, "worker-claim", name, { lease, tokenId: who.tokenId, purpose, requeued, kind: now.item.kind, head, via: "mcp-worker", shadow: true });
      return { ok: true as const, lease, secret, expiresAt: ends, requeued, head };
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

/**
 * The live lease a call proves at `at`: its id, secret and credential all match, and it is active and unexpired at `at`. Reads only.
 * Called once before a call's write (at the call's begin clock, for an early refusal) and again inside the write (at its commit clock).
 */
async function holderAt(db: Db, who: Holder, lease: number, secret: string, at: number): Promise<{ ok: true; row: data.LeaseRow } | { ok: false; reason: Refusal }> {
  const row = await data.leaseById(db, lease);
  if (!row || Number(row.token_id) !== who.tokenId || !sameHash(row.secret_hash, sha256hex(secret))) return { ok: false, reason: "unknown" };
  if (row.state !== "active") return { ok: false, reason: "ended" };
  if (Date.parse(row.expires_at) <= at) return { ok: false, reason: "expired" };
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

/** The unit of a lease, and the standing of the lease read inside the caller's write (snapshotUnit: the item, repo and holder's authority). */
const standingOf = (db: Db, row: data.LeaseRow): Promise<Snapshot> => snapshotUnit(db, row.login, { repo: row.repo, number: Number(row.number) });

/**
 * Ends a lease `revoked` when it has lost its unit (lostBy), read inside the call's write at `nowMs` (the write's clock): its unit is
 * then free for a claim at the unit as it is now. Null: it still holds. `ended`: it had ended already. Otherwise the loss, which is
 * the reason it ended.
 */
async function endIfLost(db: Db, who: Holder, row: data.LeaseRow, nowMs: number): Promise<Lost | "ended" | null> {
  const snap = await standingOf(db, row);
  const lost = lostBy(row, snap, nowMs);
  if (!lost) return null;
  if (!(await data.revokeLease(db, Number(row.id), nowMs, lost))) return "ended";
  await audit(db, who.login, "worker-revoke", unitName(row), { lease: Number(row.id), tokenId: who.tokenId, via: "mcp-worker", shadow: true, reason: lost, head: row.head_oid, nowHead: snap.item?.head_oid ?? null });
  return lost;
}

/**
 * Moves the holder's expiry on and records its progress line. The lease is proved before the write at the begin clock, and again
 * inside it at the commit clock: a lease that expired in between writes nothing, and is refused `expired`. The unit is read inside
 * the write too: a lease that has lost its unit ends (`head-moved` for a moved head, else `lost`), and its progress line is not written.
 */
export async function heartbeat(db: Db, who: Holder, lease: number, secret: string, progress: string | null, clock: Clock = Date.now): Promise<{ ok: true; expiresAt: string } | { ok: false; reason: Refusal }> {
  const found = await holderAt(db, who, lease, secret, clock());
  if (!found.ok) return found;
  return await db.write(async (): Promise<{ ok: true; expiresAt: string } | { ok: false; reason: Refusal }> => {
    // The write's own clock: every check, the touch and the new expiry below use it.
    const committed = clock();
    const inside = await holderAt(db, who, lease, secret, committed);
    if (!inside.ok) return inside;
    if (!(await takesWork(db, who.tokenId, committed))) {
      await revokeOfNoWork(db, who, inside.row, committed);
      return { ok: false, reason: "ended" };
    }
    const lost = await endIfLost(db, who, inside.row, committed);
    if (lost !== null) return { ok: false, reason: lost === "ended" ? "ended" : lost === "item moved" ? "head-moved" : "lost" };
    const ends = iso(committed + WORK_LEASE_MS);
    return (await data.touchLease(db, lease, committed, ends, progress)) ? { ok: true, expiresAt: ends } : { ok: false, reason: "ended" };
  });
}

/** Gives the unit up. An expired lease, at the write's own clock, is not written to: it is already over. */
export async function release(db: Db, who: Holder, lease: number, secret: string, reason: string, clock: Clock = Date.now): Promise<{ ok: true } | { ok: false; reason: Refusal }> {
  const found = await holderAt(db, who, lease, secret, clock());
  if (!found.ok) return found;
  const done = await db.write(async () => {
    const committed = clock();
    const inside = await holderAt(db, who, lease, secret, committed);
    if (!inside.ok) return inside.reason;
    if (!(await takesWork(db, who.tokenId, committed))) {
      await revokeOfNoWork(db, who, inside.row, committed);
      return "ended" as const;
    }
    const ended = await data.endLease(db, lease, "released", reason, committed);
    if (ended) await audit(db, who.login, "worker-release", unitName(inside.row), { lease, tokenId: who.tokenId, via: "mcp-worker", shadow: true });
    return ended ? "ok" as const : "ended" as const;
  });
  return done === "ok" ? { ok: true } : { ok: false, reason: done };
}

/**
 * Stores what the holder submitted as data and ends the lease, in one write. Shadow: nothing is published from it. The patch is
 * checked the way a build task's patch is (src/worker/patch.ts): its size, and no symlinks, binary content or paths outside the tree.
 * When the lease has lost its unit (lostBy) since the claim, the result is stored as `stale-head`, apart from current results; `lost`
 * says why (an old head, a closed item, an untracked repo, a withdrawn authority, or no identity). An expired lease at the commit clock
 * stores nothing, as in heartbeat.
 */
export async function submit(db: Db, who: Holder, lease: number, secret: string, input: { summary: string; patch: string | null }, clock: Clock = Date.now): Promise<{ ok: true; submission: number; stale: boolean; lost: Lost | null } | { ok: false; reason: Refusal }> {
  if (input.patch !== null) {
    if (Buffer.byteLength(input.patch) > PATCH_MAX_BYTES) throw new HttpError(400, "patch is larger than 1 MiB; a larger change cannot be submitted");
    const problem = patchProblem(input.patch);
    if (problem) throw new HttpError(400, `patch refused: ${problem}`);
  }
  const found = await holderAt(db, who, lease, secret, clock());
  if (!found.ok) return found;
  const patchSha = input.patch === null ? null : sha256hex(input.patch);
  const done = await db.write(async (): Promise<{ ok: true; submission: number; lost: Lost | null } | { ok: false; reason: Refusal }> => {
    const committed = clock();
    const inside = await holderAt(db, who, lease, secret, committed);
    if (!inside.ok) return inside;
    if (!(await takesWork(db, who.tokenId, committed))) {
      await revokeOfNoWork(db, who, inside.row, committed);
      return { ok: false, reason: "ended" };
    }
    const snap = await standingOf(db, inside.row);
    const lost = lostBy(inside.row, snap, committed);
    const ended = await data.endLease(db, lease, "submitted", lost ? `submitted after it lost its unit: ${lost}` : "submitted", committed);
    if (!ended) return { ok: false, reason: "ended" };
    const submission = await data.insertSubmission(db, { lease_id: lease, token_id: who.tokenId, login: who.login, summary: input.summary, patch: input.patch, patch_sha256: patchSha, created_at: iso(committed), state: lost ? "stale-head" : "stored" });
    await audit(db, who.login, "worker-submit", unitName(inside.row), { lease, submission, head: inside.row.head_oid, nowHead: snap.item?.head_oid ?? null, stale: lost !== null, lost, tokenId: who.tokenId, patchBytes: input.patch === null ? 0 : Buffer.byteLength(input.patch), patchSha256: patchSha, via: "mcp-worker", shadow: true });
    return { ok: true, submission, lost };
  });
  return done.ok ? { ok: true, submission: done.submission, stale: done.lost !== null, lost: done.lost } : done;
}

/** Ends the active leases whose credential is gone. Run inside the write that removed the credential. */
export async function endLeasesOfGoneTokens(db: Db, nowMs = Date.now()): Promise<number> {
  const ended = await data.endLeasesOfGoneTokens(db, nowMs);
  await addAudit(db, ended.map((r) => ({ login: r.login, action: "worker-revoke", target: unitName({ repo: r.repo, number: Number(r.number) }), details: { lease: r.id, tokenId: Number(r.token_id), via: "mcp-worker" } })));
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

/**
 * The repos among `repos` that are tracked and opted in to worker claims, by name, read in one go. The caller names the repos it may
 * see: there is no list of all of them here.
 */
export async function lanesOn(db: Db, repos: readonly string[]): Promise<string[]> {
  if (!repos.length) return [];
  const tracked = [...(await loadTrackedRepos(db, [...repos])).keys()].sort();
  if (!tracked.length) return [];
  const c = await readConfig(db, tracked.map((r) => settingKey(REPO_SETTINGS.workerLane.name, r)));
  return tracked.filter((r) => c.repo(r).workerLane);
}

/**
 * The caller's own leases on the repos it may see, with their submissions, the switch, the opted-in repos among them, and the counts
 * of the last day for them (no ids, no secrets). `visible` is the caller's repo view (the repos it holds read on); a repo outside it
 * is not reported at all. Each lease shows the head it is bound to (`head`: a PR's commit at its claim; null for an issue).
 */
export async function statusOf(db: Db, who: Holder, visible: ReadonlySet<string>, nowMs = Date.now()) {
  const repos = [...visible];
  const claims = (await readConfig(db, [SETTINGS.workerClaims.name])).workerClaims;
  const mine = await data.leasesOf(db, who.tokenId, 20, repos);
  const subs = await data.submissionsOf(db, mine.map((l) => Number(l.id)));
  return {
    claims,
    lanes: (await lanesOn(db, repos)).map((r) => shownRepo(r)),
    mine: mine.map((l) => ({
      lease: Number(l.id), unit: unitName({ repo: l.repo, number: Number(l.number) }), purpose: l.purpose, state: effectiveState(l, nowMs),
      head: l.head_oid, expiresAt: l.expires_at, progress: l.progress, submissions: subs.filter((s) => Number(s.lease_id) === Number(l.id)).length,
    })),
    countsLastDay: await data.countsSince(db, nowMs - DAY, repos),
  };
}
