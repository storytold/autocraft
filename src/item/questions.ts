// Questions (design 6): ask() is the only function that opens one; answers; withdrawal when the cause is gone; the inbox.
// One open question per item (the unique index questions_open); any write-maintainer of the repo may answer it, and it shows
// in the inbox of the starter, the approver and the people who wrote in the item's conversation (owner, 11-28), or, where the
// repo has a decision assignee, in that person's inbox alone (src/item/autoassign.ts).
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AUTO_RULE, type Ask, type By, type Facts, type ItemKey, type Question } from "./contract.ts";
import type { Command } from "../commands/contract.ts";
import { loadConversationsOfItem, loadMessages } from "../data/chat/index.ts";
import { answerQuestion, insertQuestion, loadItemRow, loadQuestion, moveOpenQuestion, noteParticipants, openQuestionsFor, openQuestionsOfRepos, openQuestionsWithNormalInbox, withdrawQuestion, withWriteAccess } from "../data/item/index.ts";
import { permKey } from "../data/access/index.ts";
import { addAudit } from "../data/control/index.ts";
import { causeHolds } from "./next.ts";
import { AUTO_ASSIGN_ACTOR, AUTO_ASSIGN_RESTORED_AUDIT, autoAssignOf, decisionAssigneesOf, lapsedPairsOf, recordAutoAssign } from "./autoassign.ts";

/**
 * Opens the item's one question (inside the reducer's transaction). A repo with a decision assignee shows it to that person alone
 * (src/item/autoassign.ts), when they may still answer; otherwise it goes to the normal inbox, and either way is audited. An ask that
 * replaces the same open decision (`keepInbox`) keeps the inbox it was given: an open decision does not move.
 */
export async function ask(db: Db, item: ItemKey, a: Ask, at: string): Promise<Question> {
  if (a.keepInbox && a.inbox) {
    return await insertQuestion(db, {
      item, kind: a.kind, text: a.text, recommendation: a.recommendation, options: a.options ?? [], cause: a.cause,
      taskId: a.cause.taskId ?? null, askedAt: at, inbox: a.inbox, ...(a.normalInbox ? { normalInbox: a.normalInbox } : {}),
    });
  }
  const normal = await inboxOf(db, item, a.inbox);
  const auto = await autoAssignOf(db, item.repo, normal);
  const q = await insertQuestion(db, {
    item, kind: a.kind, text: a.text, recommendation: a.recommendation, options: a.options ?? [], cause: a.cause,
    taskId: a.cause.taskId ?? null, askedAt: at, inbox: auto?.to ? [auto.to] : normal, ...(auto?.to ? { normalInbox: normal } : {}),
  });
  if (auto) await recordAutoAssign(db, item, q.id, auto, at);
  return q;
}

/** The open decisions the sweep moves back per run (restoreLapsedDecisions); the rest wait for the next run, so a sweep's round trips stay bounded. */
export const RESTORE_PER_SWEEP = 10;

const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Puts back the normal inbox of each open decision that is shown to one person alone, once that person may no longer answer (write
 * access or role lost), so that no decision stays out of every inbox. A decision the setting routed (one with a normal inbox kept,
 * Question.normalInbox) is picked whichever person the setting names now, so changing or clearing the setting does not strand it. A
 * decision opened before the normal inbox was kept (no normalInbox) is picked only while that person is the repo's current decision
 * assignee, and gets the item's normal inbox worked out now. A decision a maintainer reassigned has no normal inbox (moveOpenQuestion
 * clears it), so it is never picked unless it is the current assignee's and still shown to them alone. Each move is audited
 * (`decision-autoassign-restored`) in the same write. Run by the sweep (src/item/sweep.ts). Returns the decisions it moved.
 */
export async function restoreLapsedDecisions(db: Db, at: string): Promise<{ item: ItemKey; question: number; to: string[] }[]> {
  return await applyLapsedRestores(db, await planLapsedRestores(db), at);
}

/** A decision to move back: the question as it was read, and the inbox it goes back to. */
export type RestorePlan = { q: Question; to: string[] };

/**
 * The read half of restoreLapsedDecisions: the decisions to move back, as they are now. Writes nothing; applyLapsedRestores acts on
 * this snapshot and moves only those still as they were read.
 */
export async function planLapsedRestores(db: Db): Promise<RestorePlan[]> {
  const [assignees, routed] = await db.together(() => Promise.all([decisionAssigneesOf(db), openQuestionsWithNormalInbox(db)]));
  const byId = new Map<number, Question>();
  for (const q of [...routed, ...await openQuestionsOfRepos(db, [...assignees.keys()])]) byId.set(q.id, q);
  const candidates = [...byId.values()].sort((a, b) => a.id - b.id).filter((q) => q.inbox.length === 1
    && (q.normalInbox !== undefined || sameLogin(q.inbox[0]!, assignees.get(q.item.repo) ?? "")));

  const lapsed = await lapsedPairsOf(db, candidates.map((q) => ({ login: q.inbox[0]!, repo: q.item.repo })));
  const picked = candidates.filter((q) => lapsed.has(permKey(q.inbox[0]!, q.item.repo))).slice(0, RESTORE_PER_SWEEP);
  const moves: RestorePlan[] = [];
  for (const q of picked) {
    // A decision opened before the normal inbox was kept: its normal inbox is worked out now (one read per such decision).
    const to = q.normalInbox ?? await inboxOf(db, q.item);
    if (to.length === 1 && sameLogin(to[0]!, q.inbox[0]!)) continue;
    moves.push({ q, to });
  }
  return moves;
}

/**
 * The write half of restoreLapsedDecisions: one write moves each planned decision whose question is still as it was read (open,
 * same inbox and same normal inbox, moveOpenQuestion), and audits each move in the same write. A decision that was asked again,
 * reassigned, or otherwise changed since it was read is left alone. Returns the decisions it moved.
 */
export async function applyLapsedRestores(db: Db, moves: readonly RestorePlan[], at: string): Promise<{ item: ItemKey; question: number; to: string[] }[]> {
  if (!moves.length) return [];
  return await db.write(async () => {
    const out: { item: ItemKey; question: number; to: string[] }[] = [];
    const rows: Parameters<typeof addAudit>[1] = [];
    for (const { q, to } of moves) {
      if (!(await moveOpenQuestion(db, q.id, q.inbox, to, q.normalInbox ?? null))) continue;
      const ref = `${q.item.repo}#${q.item.number}`;
      out.push({ item: q.item, question: q.id, to });
      rows.push({ login: AUTO_ASSIGN_ACTOR, action: AUTO_ASSIGN_RESTORED_AUDIT, target: ref, at, details: { item: ref, question: q.id, configured: q.inbox[0], to } });
    }
    if (rows.length) await addAudit(db, rows);
    return out;
  });
}

/**
 * Whether an ask is the open question over again: the same kind, words, cause (its head, task and trigger) and what each answer
 * runs, compared as the questions table stores them. Asking it would withdraw the open question only to open its copy, so the
 * reducer keeps the open one.
 */
export function sameQuestion(q: Question, a: Ask): boolean {
  const stored = JSON.parse(JSON.stringify({ cause: a.cause, recommendation: a.recommendation, options: a.options ?? [] })) as Pick<Question, "cause" | "recommendation" | "options">;
  return q.kind === a.kind && q.text === a.text && isDeepStrictEqual({ cause: q.cause, recommendation: q.recommendation, options: q.options }, stored);
}

/** Records an answer; a second answer to an answered question is refused (null). */
export async function answer(db: Db, questionId: number, by: By, text: string, commands: Command[]): Promise<Question | null> {
  return await db.write(async () => {
    if (!await answerQuestion(db, questionId, by, text, commands)) return null;
    return await loadQuestion(db, questionId);
  });
}

/** Withdraws an open question whose cause no longer holds; false when it was not open. */
export async function withdraw(db: Db, question: Question, why: string, at: string): Promise<boolean> {
  return await withdrawQuestion(db, question.id, why, at);
}

/** Withdraws the open question of these facts when its cause is gone (design 6.2); the withdrawn question, for the event line. */
export async function withdrawIfGone(db: Db, facts: Facts, at: string): Promise<Question | null> {
  const q = facts.question;
  if (!q || q.state !== "open" || causeHolds(q, facts)) return null;
  const why = goneWhy(q, facts);
  if (!await withdrawQuestion(db, q.id, why, at)) return null;
  return { ...q, state: "withdrawn", withdrawn: { at, why } };
}

/** Why a question's cause is gone, as its withdrawal line says. */
export function goneWhy(q: Question, facts: Facts): string {
  const head = facts.kind === "pr" ? facts.github.head : null;
  if (q.cause.head && head && head !== q.cause.head) return t("a new head arrived");
  if (facts.kind === "pr" && facts.github.state !== "open") return facts.github.state === "merged" ? t("the pull request was merged") : t("the pull request was closed");
  if (facts.kind === "issue" && facts.github.state !== "open") return t("the issue was closed");
  if (facts.row.parked) return facts.row.parked.kind === "backlog" ? t("{login} put the item in the backlog", { login: facts.row.parked.by }) : t("{login} put the item on hold", { login: facts.row.parked.by });
  return t("its cause no longer holds");
}

/** The open questions in one person's inbox: they started, approved or wrote in the item's conversation. */
export async function inbox(db: Db, login: string): Promise<Question[]> {
  return await openQuestionsFor(db, login);
}

/**
 * Who a new question goes to: the starter, the approver, the item's chat participants, notes' writers and recipients who
 * maintain the repo, and the people the question names itself (`also`: a needed-by question's dependants' starters and approvers).
 */
export async function inboxOf(db: Db, item: ItemKey, also: readonly string[] = []): Promise<string[]> {
  const out = new Map<string, string>();
  const add = (login: string | null | undefined): void => {
    if (!login || login === AUTO_RULE || login === "autocraft") return;
    const key = login.toLowerCase();
    if (!out.has(key)) out.set(key, login);
  };
  const row = await loadItemRow(db, item);
  add(row?.started?.login);
  add(row?.approved?.login);
  const convs = await loadConversationsOfItem(db, item.repo, item.number);
  const messages = await loadMessages(db, convs.map((c) => c.id));
  for (const list of messages.values()) for (const m of list) if (m.kind === "said") add(m.author);
  // A note makes its writer and the people it names participants when they have write access: a note can name anyone.
  for (const login of await noteParticipants(db, item)) add(login);
  // People the question names beside the item's own (a needed-by question's dependants' starters and approvers) see it only
  // when they may answer it: write access to this repo.
  for (const login of await withWriteAccess(db, item.repo, also)) add(login);
  return [...out.values()];
}
