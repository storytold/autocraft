// Queries of the worker tools' leases and submissions (worker_leases, worker_submissions; src/work/leases.ts says what they mean).
// Queries only: the lifecycle and its checks are in src/work/leases.ts, and every write runs inside the caller's db.write.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { loadLoweredOf } from "../access/limits.ts";
import type { LoweredLevel } from "../../permissions/model.ts";

export type LeaseRow = {
  id: number; repo: string; number: number; token_id: number; login: string; purpose: string; secret_hash: string; state: string;
  claimed_at: string; heartbeat_at: string; expires_at: string; ended_at: string | null; end_reason: string | null; progress: string | null;
  kind: string | null; head_oid: string | null;
};
export type NewLease = Pick<LeaseRow, "repo" | "number" | "token_id" | "login" | "purpose" | "secret_hash" | "claimed_at" | "heartbeat_at" | "expires_at" | "kind" | "head_oid">;
/** An item as admission reads it: its kind, state and, for a PR, its head commit. */
export type ItemRowState = { kind: string; state: string; head_oid: string | null };
/** A login's stored write permission on a repo, with when GitHub confirmed it, and the operator's lowering of it. */
export type PermissionRow = { permission: string | null; checked_at: string | null; lowered: LoweredLevel | null };
export type SubmissionRow = { id: number; lease_id: number; token_id: number; login: string; summary: string | null; patch_sha256: string | null; state: string; created_at: string };

const LEASE_COLS = ["id", "repo", "number", "token_id", "login", "purpose", "secret_hash", "state", "claimed_at", "heartbeat_at", "expires_at", "ended_at", "end_reason", "progress", "kind", "head_oid"] as const;
const SUBMISSION_COLS = ["id", "lease_id", "token_id", "login", "summary", "patch_sha256", "state", "created_at"] as const;
const iso = (ms: number): string => new Date(ms).toISOString();

/** The newest lease of a work unit, live or ended: it holds the unit only while its state is `active`. */
export async function latestLease(db: Db, repo: string, number: number): Promise<LeaseRow | null> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("worker_leases").select(LEASE_COLS).where("repo", "=", repo).where("number", "=", number).orderBy("id", "desc").limit(1))) ?? null;
}

/** The item of a unit as it is stored now (by its exact repo key and number), or null when AutoCraft has no such item. */
export async function itemOf(db: Db, repo: string, number: number): Promise<ItemRowState | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("items").select(["kind", "state", "head_oid"]).where("repo", "=", repo).where("number", "=", number));
  return r ? { kind: String(r.kind), state: String(r.state), head_oid: r.head_oid === null ? null : String(r.head_oid) } : null;
}

/** A login's role as the access list holds it now (null: not on the list). Read with the admission snapshot, so a change of role is seen. */
export async function roleOf(db: Db, login: string): Promise<string | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("access").select("role").where((eb) => kx.ciEq(db, "login", eb.val(login))));
  return r ? String(r.role) : null;
}

/** A login's stored permission on a repo (a GitHub level word, or null) and the operator's lowering of it, for the claim's version. */
export async function permissionOf(db: Db, login: string, repo: string): Promise<PermissionRow> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("repo_permissions").select(["permission", "checked_at"]).where("repo", "=", repo).where((eb) => kx.ciEq(db, "login", eb.val(login))));
  const lowered = (await loadLoweredOf(db, login)).get(repo) ?? null;
  return { permission: r ? String(r.permission) : null, checked_at: r ? String(r.checked_at) : null, lowered };
}

/** A work credential that is still live (not deleted, not expired, with the work scope): its login's role, else null. Read inside the claim's write. */
export async function liveWorkCredential(db: Db, tokenId: number, nowMs: number): Promise<{ login: string; role: string | null } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("mcp_tokens as t").innerJoin("access as a", "a.login", "t.login")
    .select(["t.login as login", "a.role as role"])
    .where("t.id", "=", tokenId).where("t.can_work", "=", 1).where("t.expires_at", ">", iso(nowMs)));
  return r ? { login: String(r.login), role: r.role === null ? null : String(r.role) } : null;
}

/** One lease by its id (the fencing token). */
export async function leaseById(db: Db, id: number): Promise<LeaseRow | null> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("worker_leases").select(LEASE_COLS).where("id", "=", id))) ?? null;
}

/** A new lease; returns its id, which is the fencing token of the unit. */
export async function insertLease(db: Db, row: NewLease): Promise<number> {
  const q = queryDb(db);
  const r = await q.get(q.k.insertInto("worker_leases").values({ ...row, state: "active" }).returning("id"));
  return Number(r!.id);
}

/** Ends an active lease with `state`, only while it is still active and unexpired at `nowMs`: a stale holder's end writes nothing. */
export async function endLease(db: Db, id: number, state: "submitted" | "released", reason: string, nowMs: number): Promise<boolean> {
  const q = queryDb(db);
  const at = iso(nowMs);
  return Number((await q.run(q.k.updateTable("worker_leases").set({ state, ended_at: at, end_reason: reason })
    .where("id", "=", id).where("state", "=", "active").where("expires_at", ">", at))).changes) === 1;
}

/** Moves an active, unexpired lease's expiry and records its progress line; false (nothing written) when it is no longer live. */
export async function touchLease(db: Db, id: number, nowMs: number, expiresAt: string, progress: string | null): Promise<boolean> {
  const q = queryDb(db);
  const at = iso(nowMs);
  return Number((await q.run(q.k.updateTable("worker_leases").set({ heartbeat_at: at, expires_at: expiresAt, ...(progress !== null && { progress }) })
    .where("id", "=", id).where("state", "=", "active").where("expires_at", ">", at))).changes) === 1;
}

/** Ends an active lease as revoked, whatever its expiry: its holder no longer takes work (demoted, or its login gone). False when it is not active. */
export async function revokeLease(db: Db, id: number, nowMs: number, reason: string): Promise<boolean> {
  const q = queryDb(db);
  return Number((await q.run(q.k.updateTable("worker_leases").set({ state: "revoked", ended_at: iso(nowMs), end_reason: reason })
    .where("id", "=", id).where("state", "=", "active"))).changes) === 1;
}

/** Ends an expired lease that is still marked active: its unit is free for the next claim. */
export async function expireLease(db: Db, id: number, nowMs: number): Promise<boolean> {
  const q = queryDb(db);
  return Number((await q.run(q.k.updateTable("worker_leases").set({ state: "expired", ended_at: iso(nowMs), end_reason: "no heartbeat" })
    .where("id", "=", id).where("state", "=", "active").where("expires_at", "<=", iso(nowMs)))).changes) === 1;
}

/** Stores a submission for a lease; nothing reads it but people. `stale-head`: the item's head moved after the lease's claim, so the result is for an old head. */
export async function insertSubmission(db: Db, row: { lease_id: number; token_id: number; login: string; summary: string | null; patch: string | null; patch_sha256: string | null; created_at: string; state: "stored" | "stale-head" }): Promise<number> {
  const q = queryDb(db);
  const r = await q.get(q.k.insertInto("worker_submissions").values(row).returning("id"));
  return Number(r!.id);
}

/** Active leases whose credential is gone (deleted, or expired past its time): they end `revoked`, and are returned for the audit. */
export async function endLeasesOfGoneTokens(db: Db, nowMs: number): Promise<LeaseRow[]> {
  const q = queryDb(db);
  const at = iso(nowMs);
  return await q.all(q.k.updateTable("worker_leases").set({ state: "revoked", ended_at: at, end_reason: "credential ended" })
    .where("state", "=", "active")
    .where("token_id", "not in", q.k.selectFrom("mcp_tokens").select("id").where("expires_at", ">", at))
    .returning(LEASE_COLS));
}

/** Ends the active leases of a login (its tokens were just deleted by its removal): they end `revoked`. Returns how many. */
export async function revokeLeasesOfLogin(db: Db, login: string, nowMs: number): Promise<number> {
  const q = queryDb(db);
  return Number((await q.run(q.k.updateTable("worker_leases").set({ state: "revoked", ended_at: iso(nowMs), end_reason: "credential ended" })
    .where("state", "=", "active").where((eb) => kx.ciEq(db, "login", eb.val(login))))).changes);
}

/** The leases of one credential on the given repos, newest first. */
export async function leasesOf(db: Db, tokenId: number, limit: number, repos: readonly string[]): Promise<LeaseRow[]> {
  if (!repos.length) return [];
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("worker_leases").select(LEASE_COLS).where("token_id", "=", tokenId).where("repo", "in", [...repos]).orderBy("id", "desc").limit(limit));
}

/** Submissions of the given leases. */
export async function submissionsOf(db: Db, leaseIds: number[]): Promise<SubmissionRow[]> {
  if (!leaseIds.length) return [];
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("worker_submissions").select(SUBMISSION_COLS).where("lease_id", "in", leaseIds).orderBy("id", "desc"));
}

/** How many leases of `repos` started since `sinceMs`, by state: the pilot's counts for worker_status (no ids, no secrets). */
export async function countsSince(db: Db, sinceMs: number, repos: readonly string[]): Promise<{ state: string; n: number }[]> {
  if (!repos.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("worker_leases").select(["state"]).select((eb) => eb.fn.countAll().as("n"))
    .where("claimed_at", ">=", iso(sinceMs)).where("repo", "in", [...repos]).groupBy("state"));
  return rows.map((r) => ({ state: r.state, n: Number(r.n) }));
}
