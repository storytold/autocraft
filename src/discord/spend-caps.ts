// The Discord spend caps an operator sets: the dollars a day the new-issue drafts (discord_issue_daily_usd) and the attention
// signals (discord_signal_daily_usd) may spend, and the reviews one person may start in a day (discord_reviews_per_day). The
// readers in src/discord/ keep their own defaults; this writes only values they honour, and audits each change.
import type { Db } from "../db/index.ts";
import { readConfig, saveSettings, SETTINGS, type SettingPatch } from "../data/control/index.ts";

export type SpendCaps = { issueDailyUsd: number; signalDailyUsd: number; reviewsPerDay: number };
export type SpendCapsPatch = Partial<SpendCaps>;

/** The most reviews a day the reader honours (src/data/control/settings.ts discordReviewsPerDay); above it the reader keeps its default. */
export const REVIEWS_PER_DAY_MAX = 1000;

/** The most dollars a day a cap may name: a sanity ceiling that catches a typo such as 1e9, not a policy. */
export const USD_PER_DAY_MAX = 1000;

/** A value the caps refuse, with the reason the caller can show. */
export class SpendCapError extends Error {}

const KEYS = [SETTINGS.discordIssueDailyUsd.name, SETTINGS.discordSignalDailyUsd.name, SETTINGS.discordReviewsPerDay.name];

/** The caps as the settings hold them now (the readers' defaults where nothing is stored). */
export async function spendCaps(db: Db): Promise<SpendCaps> {
  const c = await readConfig(db, KEYS);
  return { issueDailyUsd: c.discordIssueDailyUsd, signalDailyUsd: c.discordSignalDailyUsd, reviewsPerDay: c.discordReviewsPerDay };
}

const usd = (v: unknown, what: string): number => {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > USD_PER_DAY_MAX) throw new SpendCapError(`${what} must be a dollar amount from 0 to ${USD_PER_DAY_MAX}`);
  return v;
};

/** Checks the caps a request sets: each given one is a dollar amount from 0 to USD_PER_DAY_MAX (`issueDailyUsd`, `signalDailyUsd`) or a whole number of reviews from 0 to REVIEWS_PER_DAY_MAX. */
export function spendCapsPatch(v: { issueDailyUsd?: unknown; signalDailyUsd?: unknown; reviewsPerDay?: unknown }): SpendCapsPatch {
  const out: SpendCapsPatch = {};
  if (v.issueDailyUsd !== undefined) out.issueDailyUsd = usd(v.issueDailyUsd, "issueDailyUsd");
  if (v.signalDailyUsd !== undefined) out.signalDailyUsd = usd(v.signalDailyUsd, "signalDailyUsd");
  if (v.reviewsPerDay !== undefined) {
    if (!Number.isInteger(v.reviewsPerDay) || (v.reviewsPerDay as number) < 0 || (v.reviewsPerDay as number) > REVIEWS_PER_DAY_MAX) {
      throw new SpendCapError(`reviewsPerDay must be a whole number from 0 to ${REVIEWS_PER_DAY_MAX}`);
    }
    out.reviewsPerDay = v.reviewsPerDay as number;
  }
  if (!Object.keys(out).length) throw new SpendCapError("give issueDailyUsd, signalDailyUsd or reviewsPerDay");
  return out;
}

/**
 * Sets the given caps and audits the change (`discord-spend-caps`, with the caps before and after and `via` when it is not the
 * dashboard). The caps are read, compared and written in one write transaction, so two changes cannot both read the same
 * "before". A cap already at the given value writes nothing. Returns the caps now.
 */
export async function setSpendCaps(db: Db, patch: SpendCapsPatch, by: string, via?: string): Promise<SpendCaps> {
  return await db.write(async () => {
    const was = await spendCaps(db);
    const now: SpendCaps = { ...was, ...patch };
    const rows: SettingPatch[] = [];
    if (patch.issueDailyUsd !== undefined && patch.issueDailyUsd !== was.issueDailyUsd) rows.push({ key: SETTINGS.discordIssueDailyUsd.name, value: String(patch.issueDailyUsd) });
    if (patch.signalDailyUsd !== undefined && patch.signalDailyUsd !== was.signalDailyUsd) rows.push({ key: SETTINGS.discordSignalDailyUsd.name, value: String(patch.signalDailyUsd) });
    if (patch.reviewsPerDay !== undefined && patch.reviewsPerDay !== was.reviewsPerDay) rows.push({ key: SETTINGS.discordReviewsPerDay.name, value: String(patch.reviewsPerDay) });
    if (rows.length) await saveSettings(db, rows, by, { action: "discord-spend-caps", target: "discord", details: { before: was, after: now, ...(via ? { via } : {}) } });
    return now;
  });
}
