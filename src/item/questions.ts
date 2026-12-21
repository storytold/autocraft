// Questions (design 6): ask() is the only function that opens one; answers; withdrawal when the cause is gone; the inbox.
// One open question per item (the unique index questions_open); any write-maintainer of the repo may answer it, and it shows
// in the inbox of the starter, the approver and the people who wrote in the item's conversation (owner, 11-28).
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AUTO_RULE, type Ask, type By, type Cause, type Facts, type ItemKey, type Question, type SnoozeChange } from "./contract.ts";
import type { Command } from "../commands/contract.ts";
import { loadConversationsOfItem, loadMessages } from "../data/chat/index.ts";
import { answerQuestion, insertQuestion, loadItemRow, loadQuestion, noteParticipants, openQuestionsFor, setQuestionSnooze, withdrawQuestion, withWriteAccess } from "../data/item/index.ts";
import { causeHolds } from "./next.ts";

/** Opens the item's one question (inside the reducer's transaction). */
export async function ask(db: Db, item: ItemKey, a: Ask, at: string): Promise<Question> {
  return await insertQuestion(db, {
    item, kind: a.kind, text: a.text, recommendation: a.recommendation, options: a.options ?? [], cause: a.cause,
    taskId: a.cause.taskId ?? null, askedAt: at, inbox: await inboxOf(db, item, a.inbox),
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

/** A stable trigger, with a conservative wording check where the record cannot identify the topic. */
function causeOf(cause: Cause, text: string): unknown {
  if (!cause) return null;
  switch (cause.kind) {
    case "recommendation":
      if (cause.pr !== undefined) return [cause.kind, "implementation", cause.pr];
      if (cause.neededBy !== undefined) return [cause.kind, "needed-by", [...cause.neededBy].sort()];
      if (cause.plan !== undefined) return [cause.kind, "plan"];
      return [cause.kind, cause.proposal, text];
    case "decision": return [cause.kind, cause.rule, cause.detail, cause.rule ? null : text];
    case "author-work": return [cause.kind, cause.from];
    case "failed-twice": return [cause.kind, cause.task, cause.trigger, cause.onMain, cause.batch, cause.checked];
    case "cannot": return [cause.kind, cause.rule, cause.detail, cause.layer, cause.carry, cause.onHead, cause.retried];
    default: return null;
  }
}

export type QuestionChange = "head" | "default-head" | "base" | "task" | "plan" | "wording" | "actions";
export type PriorQuestion = {
  id: number; askedAt: string; text: string;
  outcome: { kind: "answered"; by: string; text: string } | { kind: "withdrawn"; why: string };
  changes: QuestionChange[];
};

/** Completed occurrences of this cause, newest first. Compare their recorded evidence with the open question. */
export function priorQuestions(current: Question, history: readonly Question[]): PriorQuestion[] {
  if (current.state !== "open") return [];
  const cause = causeOf(current.cause, current.text);
  if (!cause) return [];
  const out: PriorQuestion[] = [];
  for (const prior of history) {
    if (prior.id >= current.id || prior.kind !== current.kind || prior.item.repo !== current.item.repo || prior.item.number !== current.item.number) continue;
    const outcome = prior.state === "answered" && prior.answer ? { kind: "answered" as const, by: prior.answer.by.login, text: prior.answer.text }
      : prior.state === "withdrawn" && prior.withdrawn ? { kind: "withdrawn" as const, why: prior.withdrawn.why } : null;
    if (!outcome || !isDeepStrictEqual(cause, causeOf(prior.cause, prior.text))) continue;
    const a = prior.cause, b = current.cause;
    const changes: QuestionChange[] = [];
    if (a.head && b.head && a.head !== b.head) changes.push("head");
    if (a.taskId != null && b.taskId != null && a.taskId !== b.taskId) changes.push("task");
    if (a.kind === "cannot" && b.kind === "cannot") {
      if (a.defaultHead && b.defaultHead && a.defaultHead !== b.defaultHead) changes.push("default-head");
      if (a.base && b.base && a.base !== b.base) changes.push("base");
    }
    if (a.kind === "recommendation" && b.kind === "recommendation" && a.plan != null && b.plan != null && a.plan !== b.plan) changes.push("plan");
    if (prior.text !== current.text) changes.push("wording");
    if (!isDeepStrictEqual(prior.recommendation, current.recommendation) || !isDeepStrictEqual(prior.options, current.options)) changes.push("actions");
    out.push({ id: prior.id, askedAt: prior.askedAt, text: prior.text, outcome, changes });
  }
  return out.sort((a, b) => b.id - a.id);
}

/** A personal preference only. The question and its ability to be answered remain unchanged. */
export async function snooze(db: Db, item: ItemKey, id: number, login: string, assignmentVersion: number, change: SnoozeChange): Promise<boolean> {
  return await setQuestionSnooze(db, item, id, login.toLowerCase(), assignmentVersion, change);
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
