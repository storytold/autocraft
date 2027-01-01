// The tiers an owner sets for a Task Runner (set_runner_tiers, the Connect page). Each model is checked against the runner's
// harness and against the families its tier accepts (`remote_models`), stored on its row (remote_helpers.tiers), audited as
// `runner-tiers`, and sent back on the runner's next claim (ClaimReply.tiers): the runner applies it over its own setting and
// reports the models it runs in its status. A tier set to null is not advertised, so the runner takes none of its calls.
import type { Db } from "../db/index.ts";
import { addAudit } from "../data/control/index.ts";
import { loadRunnerTiers, saveRunnerTiers } from "../data/runners/index.ts";
import { runnerChanged } from "./core-events.ts";
import { acceptedModels, familyOf } from "./mode.ts";
import { MODEL_FAMILIES, MODEL_ID, MODEL_NAME_MAX, TIER_NAMES, type HarnessId, type ServedTiers, type Tier } from "./protocol.ts";

/** The first Task Runner version that applies ServedTiers; an older one keeps its own setting. */
export const TIERS_HELPER = "1.19.0";

/** A change from a request: per tier a model name, null (advertise no such tier) or "" (back to the runner's own setting). */
export type TierChange = Partial<Record<Tier, string | null | "">>;

/** A change the owner may not make: the message says why. Other errors are the server's own. */
export class TierRefused extends Error {}

/** A `tiers` object from a request, checked for its shape: only top, mid and small, each a model name, null or "". */
export function parseTierChange(raw: unknown): TierChange {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TierRefused("tiers must be an object with top, mid and/or small");
  const out: TierChange = {};
  for (const [t, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!(TIER_NAMES as readonly string[]).includes(t)) throw new TierRefused(`unknown tier ${t}: use top, mid or small`);
    if (v === null) out[t as Tier] = null;
    else if (typeof v === "string" && v.trim().length <= MODEL_NAME_MAX) out[t as Tier] = v.trim().toLowerCase();
    else throw new TierRefused(`${t}: a model name of up to ${MODEL_NAME_MAX} characters, null to advertise no ${t} tier, or "" for the runner's own setting`);
  }
  if (!Object.keys(out).length) throw new TierRefused("name at least one tier: top, mid or small");
  return out;
}

/** Whether `model` names a model of `harness`: one of its family names, or a full id of its family. */
export const knownModel = (harness: HarnessId, model: string): boolean => MODEL_FAMILIES[harness].includes(model) || MODEL_ID[harness].test(model);

/**
 * Checks the models of a change against the runner's harness (a known model of it) and the families each tier accepts
 * (remote_models), so the runner's model counts for the tier it is set for. Throws TierRefused with the reason.
 */
export function checkTierChange(change: TierChange, harness: HarnessId, accepted: Record<Tier, string[]>): void {
  for (const [t, m] of Object.entries(change) as [Tier, string | null | ""][]) {
    if (!m) continue;
    if (!knownModel(harness, m)) throw new TierRefused(`${m} is no ${harness} model: use ${MODEL_FAMILIES[harness].join(", ")}, or a full id such as ${harness === "claude" ? "claude-opus-5-5" : "gpt-6.3-astra"}`);
    if (familyOf(m, accepted[t]) === null) throw new TierRefused(`the ${t} tier accepts ${accepted[t].join(" or ")} models (remote_models), so ${m} is not its model`);
  }
}

/** The tiers the owner set for `login`'s Task Runner `tokenId` as its status or claim reply carries them, with their revision: {} and 0 while none is set, or no live credential. */
export async function tiersOfRunner(db: Db, login: string, tokenId: number, now: number = Date.now()): Promise<{ tiers: ServedTiers; tiersRev: number }> {
  const r = await loadRunnerTiers(db, login, tokenId, now);
  return { tiers: r?.tiers ?? {}, tiersRev: r?.tiersRev ?? 0 };
}

/** The tiers after a change: a model or null sets the tier, "" takes its entry away. */
export function mergeTierChange(prev: ServedTiers, change: TierChange): ServedTiers {
  const next: ServedTiers = { ...prev };
  for (const t of TIER_NAMES) {
    const v = change[t];
    if (v === undefined) continue;
    if (v === "") delete next[t];
    else next[t] = v;
  }
  return next;
}

/**
 * Sets the tiers of `login`'s Task Runner `tokenId`, checked and audited (`runner-tiers`), with the items waiting on the user's
 * runners re-checked. Returns the stored tiers and harness, or null when `login` has no such live runner credential. A change that
 * changes nothing is not audited. Throws TierRefused for a change the owner may not make.
 *
 * The stored tiers are read, merged and written in one write transaction with the audit row, so two changes in flight at once
 * each merge into what the other left (neither saves over it), and the audit's `was` is what this change actually replaced.
 * A refusal throws out of the transaction, which then stores and audits nothing.
 */
export async function setRunnerTiers(db: Db, login: string, tokenId: number, change: TierChange, now: number = Date.now()): Promise<{ tiers: ServedTiers; harness: HarnessId } | null> {
  const out = await db.write(async (): Promise<{ tiers: ServedTiers; harness: HarnessId; changed: boolean } | null> => {
    const cur = await loadRunnerTiers(db, login, tokenId, now);
    if (!cur) return null;
    if (cur.harness !== "claude" && cur.harness !== "codex") throw new TierRefused("this Task Runner has not reported its harness yet: start it once (autocraft work), then set its tiers");
    checkTierChange(change, cur.harness, await acceptedModels(db));
    const tiers = mergeTierChange(cur.tiers, change);
    // Checked after the merge: a runner with no tier advertised takes no calls at all, whichever change would leave it so.
    if (TIER_NAMES.every((t) => tiers[t] === null)) throw new TierRefused("every tier would be not advertised, so this Task Runner would take no calls: keep one tier a model, or give one back with \"\"");
    if (JSON.stringify(tiers) === JSON.stringify(cur.tiers)) return { tiers, harness: cur.harness, changed: false };
    // The revision counts up from the stored one: writes are serialized, so two changes in flight never share a revision.
    await saveRunnerTiers(db, { tokenId, tiers, rev: cur.tiersRev + 1 });
    await addAudit(db, [{ login, action: "runner-tiers", target: login, details: { id: tokenId, change, tiers, was: cur.tiers } }]);
    return { tiers, harness: cur.harness, changed: true };
  });
  if (out?.changed) await runnerChanged(db, login);
  return out && { tiers: out.tiers, harness: out.harness };
}
