// Only recorded waits and decisions. A running task, a car checking its head and the passage of time are not blockers.
import { createHash } from "node:crypto";
import { loadItemRows, loadMergeWaits, type MergeWaitRow } from "../../../data/item/index.ts";
import type { Db } from "../../../db/index.ts";
import { tk } from "../../../i18n/index.ts";
import { itemId, refs, type ItemKey, type RunnerWhy } from "../../../item/contract.ts";
import { HttpError } from "../../server/util.ts";
import type { Req } from "../../types.ts";
import { visibleRepos } from "../visible.ts";
import { reader, veiled } from "./common.ts";
import type { BottlenecksResponse, MergeBottleneck } from "./shapes.ts";

type Cause = Omit<MergeBottleneck, "id" | "oldest" | "affected">;
const runnerReason: Record<RunnerWhy, string> = {
  offline: tk("Task Runner offline"), busy: tk("All runner slots in use"), "at-limit": tk("Runner call limit reached"),
  reserved: tk("Runner slots reserved"), "quota-held": tk("Runner quota on hold"), "login-refresh": tk("Runner sign-in required"),
  "not-ready": tk("Task Runner not ready"), "no-model": tk("No compatible runner model"), version: tk("Runner update required"),
  "not-opted-in": tk("No runner opted in"), "manual-only": tk("Runner set to manual only"),
};

/** Follow only an explicit item reference. Reconstruct the key so no other fields of stored detail reach the reader. */
function upstream({ item, wait }: MergeWaitRow): ItemKey | null {
  if (!wait?.detail) return null;
  if (wait.kind === "item") {
    const match = /^(.+)#([1-9]\d*)$/.exec(wait.ref);
    if (!match || wait.detail.hidden || (wait.detail.item && itemId(wait.detail.item) !== wait.ref)) return null;
    return { repo: match[1]!, number: Number(match[2]) };
  }
  if (wait.kind === "github" && wait.detail.what === "upstream" && !wait.detail.hidden && wait.detail.item) {
    const { repo, number } = wait.detail.item;
    return typeof repo === "string" && Number.isSafeInteger(number) ? { repo, number } : null;
  }
  if (wait.kind === "ci" && wait.detail.close?.kind === "resolution" && Number.isSafeInteger(wait.detail.close.behind)) {
    return { repo: item.repo, number: wait.detail.close.behind };
  }
  return null;
}

function causeOf({ item, state, wait, since, parkedKind }: MergeWaitRow): Cause | null {
  const { repo } = item;
  if (state === "asking") return since === null
    ? { kind: "unknown", reason: tk("Decision details unavailable"), target: item }
    : { kind: "decision", reason: tk("Decision needed"), target: item };
  if (state === "parked") return { kind: "hold", reason: parkedKind === "backlog" ? tk("In the backlog") : tk("On hold"), target: item };
  if (!wait?.detail) return null;
  const opaque: Cause = { kind: "unknown", reason: tk("Upstream details unavailable"), target: item };
  const { kind } = wait;
  switch (wait.kind) {
    case "ci": {
      const d = wait.detail;
      if (d.main || wait.ref === refs.main(repo)) return { kind, repo, reason: tk("Default branch checks failing"), action: "main-ci" };
      if (Array.isArray(d.stuck) && d.stuck.length) return { kind, reason: tk("CI checks stuck"), target: item };
      if (d.held) return { kind, repo, reason: tk("Merge train retry pending"), action: "train" };
      switch (d.close?.kind) {
        case "resolution": return opaque;
        case "red": return { kind, repo, reason: tk("Failing car ahead"), action: "train" };
        case "slots": return { kind, repo, reason: tk("All train CI slots in use"), action: "train" };
        case "publish": return { kind, repo, reason: tk("Cars failed to publish"), action: "train" };
        case "repin": return { kind, repo, reason: tk("Waiting for dependency updates"), action: "train" };
        case "unreadable": return { kind, target: item, reason: tk("Cannot read PR head") };
        default: return null;
      }
    }
    case "runner": {
      const why = wait.detail.why;
      if (typeof why !== "string") return null; // A runner has room and can claim the task.
      return { kind, action: "runner", reason: Object.hasOwn(runnerReason, why) ? runnerReason[why] : tk("Waiting for a Task Runner"),
        ...(wait.ref === refs.repo(repo) && { repo }) };
    }
    case "item": return wait.ref.startsWith("batch:")
      ? { kind, repo, reason: tk("Waiting for an earlier car"), action: "train" }
      : opaque;
    case "github":
      switch (wait.detail.what) {
        case "upstream": return opaque;
        case "changes-requested": return { kind, target: item, reason: tk("Changes requested") };
        case "rate-limit": case "budget": return { kind, reason: tk("GitHub rate limit reached") };
        case "dep-check": case "dep-default": return { kind, target: item, reason: tk("Waiting for a dependency check") };
        case "refused": return { kind, target: item, reason: tk("GitHub refused a request") };
        default: return { kind, target: item, reason: tk("Waiting for GitHub") };
      }
    case "paused":
      switch (wait.detail.by) {
        case "limit": return { kind, reason: tk("Limit reached") };
        case "dry-run": return { kind, repo, reason: tk("Merge train in dry run"), action: "train" };
        case "breaker": return { kind, reason: tk("Circuit breaker open") };
        case "packages": return { kind, repo, reason: tk("Missing build packages") };
        case "source-size": return { kind, repo, reason: tk("Source size limit exceeded") };
        case "clone-incomplete": return { kind, repo, reason: tk("Incomplete repository clone") };
        default: return { kind, ...(wait.ref !== refs.switch("*") && { repo }), reason: tk("Work paused") };
      }
    case "pod": return { kind, repo, reason: wait.detail.pool === "build" ? tk("Waiting for build capacity") : tk("Waiting for a workspace") };
    case "infra": return { kind, reason: tk("Waiting for infrastructure recovery") };
    case "access": return { kind, reason: tk("Sign-in required") };
    case "author": return { kind, reason: wait.detail.what === "ready" ? tk("Waiting for draft to be ready") : tk("Waiting for author") };
    case "backoff": return { kind, target: item, reason: tk("Waiting to retry") };
  }
}

// Bound total work and response size even when many starts share a long chain.
const MAX_VISITS = 50_000;
const tooLarge = () => new HttpError(422, tk("Too many merge dependencies. Select a narrower project."));

/** A cycle has one stable representative regardless of where a chain enters it. Stop before any opaque hop. */
function trace(start: MergeWaitRow, rows: Map<string, MergeWaitRow>, edges: Map<string, ItemKey>, budget: { remaining: number }):
  { chain: ItemKey[]; cause: Cause; resource?: string } | null {
  const chain: ItemKey[] = [];
  const seen = new Map<string, number>();
  let row = start;
  for (;;) {
    if (--budget.remaining < 0) throw tooLarge();
    const id = itemId(row.item);
    const index = seen.get(id);
    if (index !== undefined) {
      const cycle = [start.item, ...chain].slice(index);
      const target = cycle.reduce((a, b) => itemId(a) < itemId(b) ? a : b);
      return { chain, cause: { kind: "cycle", reason: tk("Dependency cycle"), target } };
    }
    seen.set(id, seen.size);
    const next = edges.get(id);
    if (!next) {
      const cause = causeOf(row);
      if (cause) return { chain, cause, resource: row.wait?.ref };
      return chain.length ? { chain, cause: { kind: "item", reason: tk("Waiting for upstream item"), target: row.item } } : null;
    }
    chain.push(next);
    const parent = rows.get(itemId(next));
    if (!parent) return { chain, cause: { kind: "item", reason: tk("Waiting for upstream item"), target: next } };
    row = parent;
  }
}

export async function get(db: Db, req: Req): Promise<BottlenecksResponse> {
  const [repos, r] = await Promise.all([visibleRepos(db, req), reader(db, req)]);
  const only = req.query.get("repo");
  const allowed = new Set(repos);
  if (only && !allowed.has(only)) return { repos, groups: [] };
  const visible = (k: ItemKey) => allowed.has(k.repo) && Number.isSafeInteger(k.number) && k.number > 0 && !veiled(r, k);
  const rows = new Map<string, MergeWaitRow>();
  const waits = await loadMergeWaits(db, repos, MAX_VISITS + 1);
  if (waits.length > MAX_VISITS) throw tooLarge();
  for (const row of waits) if (visible(row.item)) rows.set(itemId(row.item), row);
  // A working or idle upstream has no wait row. Check those endpoints together before making any item links.
  const edges = new Map<string, ItemKey>();
  const missing = new Map<string, ItemKey>();
  for (const [id, row] of rows) {
    const next = upstream(row);
    if (!next || !visible(next)) continue;
    edges.set(id, next);
    if (!rows.has(itemId(next))) missing.set(itemId(next), next);
  }
  const endpoints = await loadItemRows(db, [...missing.values()]);
  for (const [id, next] of edges) if (!rows.has(itemId(next)) && !endpoints.has(itemId(next))) edges.delete(id);

  const budget = { remaining: MAX_VISITS };
  const groups = new Map<string, MergeBottleneck>();
  for (const row of rows.values()) {
    if (!row.merging || (only && row.item.repo !== only)) continue;
    const result = trace(row, rows, edges, budget);
    if (!result) continue;
    const { cause, chain } = result;
    // Even group membership reveals which PRs share a personal runner. Only staff see that split.
    const runner = r.staff && cause.kind === "runner" && result.resource?.startsWith("login:") ? result.resource : null;
    const key = JSON.stringify([cause, runner]);
    let group = groups.get(key);
    if (!group) {
      group = { ...cause, id: createHash("sha256").update(key).digest("hex"), oldest: null, affected: [] };
      groups.set(key, group);
    }
    const since = row.since && Number.isFinite(Date.parse(row.since)) ? new Date(row.since).toISOString() : null;
    group.affected.push({ item: row.item, since, chain });
    if (since && (!group.oldest || since < group.oldest)) group.oldest = since;
  }
  const byItem = (a: ItemKey, b: ItemKey) => a.repo.localeCompare(b.repo) || a.number - b.number;
  const time = (g: MergeBottleneck) => g.oldest ? Date.parse(g.oldest) : Infinity;
  for (const g of groups.values()) g.affected.sort((a, b) => byItem(a.item, b.item));
  return { repos, groups: [...groups.values()].sort((a, b) => b.affected.length - a.affected.length
    || time(a) - time(b) || byItem(a.affected[0]!.item, b.affected[0]!.item)) };
}
