// Only recorded waits and decisions. A running task, a car checking its head and the passage of time are not blockers.
import { createHash } from "node:crypto";
import { loadMergeWaits, type MergeWaitRow } from "../../../data/item/index.ts";
import type { Db } from "../../../db/index.ts";
import { tk } from "../../../i18n/index.ts";
import { itemId, refs, type ItemKey, type RunnerWhy } from "../../../item/contract.ts";
import { HttpError } from "../../server/util.ts";
import type { Req } from "../../types.ts";
import { canSeeInternals } from "../staff.ts";
import { quietVisibility, visibleRepos } from "../visible.ts";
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

// Bound the graph read and the total size of the returned chains independently.
const MAX_ITEMS = 50_000;
const MAX_VISITS = 50_000;
// Upstream keys are loaded in batches by level. Bound sequential database reads on deep chains.
const MAX_LEVELS = 512;

/** A cycle has one stable representative regardless of where a chain enters it. Stop before any opaque hop. */
function trace(start: MergeWaitRow, rows: Map<string, MergeWaitRow>, edges: Map<string, ItemKey>, budget: { remaining: number }):
  { chain: ItemKey[]; cause: Cause; resource?: string } | null {
  const chain: ItemKey[] = [];
  const seen = new Map<string, number>();
  let row = start;
  for (;;) {
    if (--budget.remaining < 0) throw new HttpError(422, tk("Merge dependency chains are too large to rank in one view."));
    const id = itemId(row.item);
    const index = seen.get(id);
    if (index !== undefined) {
      const cycle = [start.item, ...chain].slice(index);
      const target = cycle.reduce((a, b) => itemId(a) < itemId(b) ? a : b);
      return { chain, cause: { kind: "cycle", reason: tk("Dependency cycle"), target } };
    }
    seen.set(id, seen.size);
    const next = edges.get(id);
    const parent = next && rows.get(itemId(next));
    if (!parent) {
      const cause = causeOf(row);
      if (cause) return { chain, cause, resource: row.wait?.ref };
      return chain.length ? { chain, cause: { kind: "item", reason: tk("Waiting for upstream item"), target: row.item } } : null;
    }
    chain.push(next);
    row = parent;
  }
}

export async function get(db: Db, req: Req): Promise<BottlenecksResponse> {
  const repos = await visibleRepos(db, req);
  const only = req.query.get("repo");
  const allowed = new Set(repos);
  if (!repos.length || (only && !allowed.has(only))) return { repos, groups: [], quietGrantMs: null };
  const { starts, rows, edges, deadlines } = await db.read(async () => {
    // Read hidden refs once. A correlated lookup per wait scans every finding in that repository.
    const { hidden: quiet, deadlines } = await quietVisibility(db, req);
    const starts = await loadMergeWaits(db, { quiet, repos: only ? [only] : repos, limit: MAX_ITEMS + 1 });
    if (starts.length > MAX_ITEMS) throw new HttpError(422, only || repos.length === 1
      ? tk("Too many waiting pull requests to rank in this repository.")
      : tk("Too many waiting pull requests to rank. Select an affected repository to narrow the view."));

    // Walk only dependencies reachable from the selected starts. An affected-repo filter leaves other visible repos available
    // as upstreams. A missing or quiet endpoint is checked once and never linked.
    const rows = new Map(starts.map((row) => [itemId(row.item), row]));
    const edges = new Map<string, ItemKey>();
    const lookedUp = new Set(rows.keys());
    let frontier = starts;
    for (let level = 0; frontier.length; level++) {
      const pending: ItemKey[] = [];
      for (const row of frontier) {
        const next = upstream(row);
        if (!next || !allowed.has(next.repo) || !Number.isSafeInteger(next.number) || next.number <= 0) continue;
        const id = itemId(next);
        if (quiet.has(id)) continue;
        edges.set(itemId(row.item), next);
        if (lookedUp.has(id)) continue;
        lookedUp.add(id);
        pending.push(next);
      }
      if (!pending.length) break;
      if (level >= MAX_LEVELS) throw new HttpError(422, tk("A merge dependency chain is too long to rank."));
      if (lookedUp.size > MAX_ITEMS) throw new HttpError(422, tk("Too many upstream items to rank merge bottlenecks in one view."));
      frontier = await loadMergeWaits(db, { items: pending });
      for (const row of frontier) rows.set(itemId(row.item), row);
    }
    return { starts, rows, edges, deadlines };
  });

  const budget = { remaining: MAX_VISITS };
  const groups = new Map<string, MergeBottleneck>();
  const staff = canSeeInternals(req);
  for (const row of starts) {
    const result = trace(row, rows, edges, budget);
    if (!result) continue;
    const { cause, chain } = result;
    // Even group membership reveals which PRs share a personal runner. Only staff see that split.
    const runner = staff && cause.kind === "runner" && result.resource?.startsWith("login:") ? result.resource : null;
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
  const sorted = [...groups.values()].sort((a, b) => b.affected.length - a.affected.length
    || time(a) - time(b) || byItem(a.affected[0]!.item, b.affected[0]!.item));
  // Upstreams may be in any visible repo, even when the affected repo is selected.
  const deadline = repos.reduce((first, repo) => Math.min(first, deadlines.get(repo) ?? Infinity), Infinity);
  return { repos, groups: sorted, quietGrantMs: Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : null };
}
