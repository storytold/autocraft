// Questions (design 6): ask() is the only function that opens one; answers; withdrawal when the cause is gone; the inbox.
// One open question per item (the unique index questions_open); any write-maintainer of the repo may answer it, and it shows
// in the inbox of the starter, the approver and the people who wrote in the item's conversation (owner, 11-28), or, where the
// repo has a decision assignee, in that person's inbox alone (src/item/autoassign.ts).
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AUTO_RULE, type Ask, type By, type Facts, type ItemKey, type Question } from "./contract.ts";
import type { Command } from "../commands/contract.ts";
import { conversationsOfItems, loadMessages } from "../data/chat/index.ts";
import { answerQuestion, grantsWrite, insertQuestion, loadItemRows, loadQuestion, loadQuestionsByIds, moveOpenQuestions, noteLoginsOfItems, openQuestionsFor, openQuestionsOfRepos, openQuestionsWithNormalInbox, withdrawQuestion, type QuestionMove } from "../data/item/index.ts";
import { loadAccess, loadPermissions, permKey } from "../data/access/index.ts";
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

/** A decision the restore moved back: its item, its question, and the inbox it went to. */
type Restored = { item: ItemKey; question: number; to: string[] };

/**
 * Puts back the normal inbox of each open decision that is shown to one person alone, once that person may no longer answer (write
 * access or role lost), so that no decision stays out of every inbox. A decision the setting routed (one with a normal inbox kept,
 * Question.normalInbox) is picked whichever person the setting names now, so changing or clearing the setting does not strand it. A
 * decision opened before the normal inbox was kept (no normalInbox) is picked only while that person is the repo's current decision
 * assignee. A decision a maintainer reassigned has no normal inbox (moveOpenQuestion clears it), so it is never picked unless it is
 * the current assignee's and still shown to them alone. Each move is audited (`decision-autoassign-restored`) in the same write. Run
 * by the sweep (src/item/sweep.ts). Returns the decisions it moved.
 */
export async function restoreLapsedDecisions(db: Db, at: string, o: RestoreOptions = {}, inputs?: RestoreInputs): Promise<Restored[]> {
  return await applyLapsedRestores(db, await planLapsedRestores(db, inputs), at, o);
}

/** What a restore's plan starts from: the decision assignees by repo, and the open decisions that keep a normal inbox. */
export type RestoreInputs = { assignees: Map<string, string>; routed: Question[] };

/**
 * The first reads of a restore's plan (restoreInputsOf), issued together: the sweep puts them in its own read wave, so a sweep whose
 * restore has no decision to move costs no round trip of its own. 2 statements.
 */
export async function restoreInputsOf(db: Db): Promise<RestoreInputs> {
  const [assignees, routed] = await Promise.all([decisionAssigneesOf(db), openQuestionsWithNormalInbox(db)]);
  return { assignees, routed };
}

/** A decision to move back, as it was read. Where it goes is worked out when it is moved (applyLapsedRestores). */
export type RestorePlan = { q: Question };

/**
 * Test seam: `racing(attempt)` runs in the write after each attempt's reads and before its compare-and-set, where another write
 * would land between the two on Postgres. Production passes nothing.
 */
export type RestoreOptions = { racing?: (attempt: number) => Promise<void> };

/** The tries a move gets when its compare-and-set loses: each try reads the decision again first. After the last, it is left as it is. */
export const RESTORE_TRIES = 3;

/**
 * Whether a decision may be moved back, as it is now: open, shown to one person alone, and either with a normal inbox kept (the
 * setting routed it) or with that person as the repo's current decision assignee. A decision a maintainer reassigned has no normal
 * inbox, so it is picked only in the second case.
 */
function restoreCandidate(q: Question, assignees: ReadonlyMap<string, string>): boolean {
  return q.state === "open" && q.inbox.length === 1 && (q.normalInbox !== undefined || sameLogin(q.inbox[0]!, assignees.get(q.item.repo) ?? ""));
}

/**
 * The read half of restoreLapsedDecisions: the decisions to move back, as they are now, at most RESTORE_PER_SWEEP. Writes nothing, and
 * reads in a fixed number of waves whatever the number of decisions (the holders' access is one wave; nothing is read per decision).
 */
export async function planLapsedRestores(db: Db, inputs?: RestoreInputs): Promise<RestorePlan[]> {
  const { assignees, routed } = inputs ?? await db.together(() => restoreInputsOf(db));
  const byId = new Map<number, Question>();
  for (const q of [...routed, ...await openQuestionsOfRepos(db, [...assignees.keys()])]) byId.set(q.id, q);
  const candidates = [...byId.values()].sort((a, b) => a.id - b.id).filter((q) => restoreCandidate(q, assignees));

  const lapsed = await lapsedPairsOf(db, candidates.map((q) => ({ login: q.inbox[0]!, repo: q.item.repo })));
  return candidates.filter((q) => lapsed.has(permKey(q.inbox[0]!, q.item.repo))).slice(0, RESTORE_PER_SWEEP).map((q) => ({ q }));
}

/** A move the restore needs, as it was decided from the rows read in one attempt, with where the decision goes (`to`). */
type RestoreMove = { q: Question; to: string[]; move: QuestionMove };

/**
 * One attempt's read of applyLapsedRestores: the planned decisions as they are now, in a fixed number of waves whatever their number (the
 * rows; then the holders' access and the legacy items' normal inboxes), decided in memory. A planned decision still needs a move when it is open,
 * still shown to the same person alone, and still of the same kind (a normal inbox kept, or none: a decision a maintainer reassigned
 * has lost its normal inbox), and that person may no longer answer. Its new inbox is the normal inbox as it is now: the one kept, or,
 * for a legacy decision, the item's normal inbox read here. The setting is not consulted, so a decision goes back as it was planned.
 */
async function restoreMovesNow(db: Db, plans: readonly RestorePlan[]): Promise<RestoreMove[]> {
  const planned = new Map(plans.map(({ q }) => [q.id, q]));
  const rows = await loadQuestionsByIds(db, [...planned.keys()]);
  const cand = rows.filter((f) => {
    const p = planned.get(f.id)!;
    return f.state === "open" && isDeepStrictEqual(f.inbox, p.inbox) && (f.normalInbox !== undefined) === (p.normalInbox !== undefined);
  });
  const holders = [...new Map(cand.map((q) => [permKey(q.inbox[0]!, q.item.repo), { login: q.inbox[0]!, repo: q.item.repo }])).values()];
  const legacy = cand.filter((q) => q.normalInbox === undefined).map((q) => q.item);
  const [lapsed, fresh] = await db.together(() => Promise.all([lapsedPairsOf(db, holders), inboxesOf(db, legacy)]));

  const out: RestoreMove[] = [];
  for (const q of cand) {
    if (!lapsed.has(permKey(q.inbox[0]!, q.item.repo))) continue;
    const to = q.normalInbox ?? fresh.get(itemRef(q.item)) ?? [];
    if (to.length === 1 && sameLogin(to[0]!, q.inbox[0]!)) continue;
    out.push({ q, to, move: { id: q.id, from: q.inbox, fromNormal: q.normalInbox ?? null, inbox: to } });
  }
  return out;
}

/**
 * The write half of restoreLapsedDecisions, in one write. Each attempt reads the planned decisions as they are now (restoreMovesNow),
 * so no move uses an inbox read before the write, then sends every move that remains as one compare-and-set (moveOpenQuestions: still
 * open, with the inbox and normal inbox it was read with). A move that loses its compare, because another write changed the decision
 * since it was read, is read again and tried once more, up to RESTORE_TRIES in all; one still losing after the last try is left as it
 * is, not audited. Each move that lands is audited (`decision-autoassign-restored`) in the same write. A decision asked again,
 * reassigned, or otherwise changed so that it is no longer a candidate is left alone. Returns the decisions moved.
 */
export async function applyLapsedRestores(db: Db, plans: readonly RestorePlan[], at: string, o: RestoreOptions = {}): Promise<Restored[]> {
  if (!plans.length) return [];
  return await db.write(async () => {
    const out: Restored[] = [];
    const rows: Parameters<typeof addAudit>[1] = [];
    const byId = new Map(plans.map((p) => [p.q.id, p]));
    let pending: readonly RestorePlan[] = plans;
    for (let attempt = 1; pending.length && attempt <= RESTORE_TRIES; attempt++) {
      const moves = await restoreMovesNow(db, pending);
      if (!moves.length) break;
      await o.racing?.(attempt);
      const moved = await moveOpenQuestions(db, moves.map((m) => m.move));
      for (const { q, to } of moves) {
        if (!moved.has(q.id)) continue;
        const ref = `${q.item.repo}#${q.item.number}`;
        out.push({ item: q.item, question: q.id, to });
        rows.push({ login: AUTO_ASSIGN_ACTOR, action: AUTO_ASSIGN_RESTORED_AUDIT, target: ref, at, details: { item: ref, question: q.id, configured: q.inbox[0], to } });
      }
      pending = moves.filter(({ q }) => !moved.has(q.id)).map(({ q }) => byId.get(q.id)!);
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

/** `repo#number`: the key of an item in the maps the batched reads return. */
const itemRef = (item: ItemKey): string => `${item.repo}#${item.number}`;

/**
 * Who a new question goes to: the starter, the approver, the item's chat participants, notes' writers and recipients who
 * maintain the repo, and the people the question names itself (`also`: a needed-by question's dependants' starters and approvers).
 */
export async function inboxOf(db: Db, item: ItemKey, also: readonly string[] = []): Promise<string[]> {
  return (await inboxesOf(db, [item], also)).get(itemRef(item)) ?? [];
}

/**
 * inboxOf of several items, by `repo#number`, in two waves whatever their number: the items' rows, conversations and note rows, then
 * the messages and the access the note writers and `also` need (`also` applies to each item, in its repo).
 */
export async function inboxesOf(db: Db, items: readonly ItemKey[], also: readonly string[] = []): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!items.length) return out;
  const pairs = items.map((i): [string, number] => [i.repo, i.number]);
  const [rows, convs, notes] = await db.together(() => Promise.all([loadItemRows(db, [...items]), conversationsOfItems(db, pairs), noteLoginsOfItems(db, pairs)]));
  const convIds = [...convs.values()].flat().map((c) => c.id);

  // Who may write to each item's repo is decided for the note writers and recipients and for `also`, lowercased, one read of each.
  const access = new Map<string, { login: string; repo: string }>();
  const want = (login: string, repo: string): void => { access.set(permKey(login.toLowerCase(), repo), { login: login.toLowerCase(), repo }); };
  for (const item of items) {
    for (const n of notes.get(itemRef(item)) ?? []) { want(n.from, item.repo); want(n.to, item.repo); }
    for (const login of also) want(login, item.repo);
  }
  const logins = [...new Set([...access.values()].map((a) => a.login))];
  const [messages, users, perms] = await db.together(() => Promise.all([loadMessages(db, convIds), loadAccess(db, logins), loadPermissions(db, [...access.values()])]));
  const writes = (repo: string, login: string): boolean => grantsWrite(users, perms, repo, login.toLowerCase());

  for (const item of items) {
    const who = new Map<string, string>();
    const add = (login: string | null | undefined): void => {
      if (!login || login === AUTO_RULE || login === "autocraft") return;
      const key = login.toLowerCase();
      if (!who.has(key)) who.set(key, login);
    };
    const row = rows.get(itemRef(item));
    add(row?.started?.login);
    add(row?.approved?.login);
    for (const c of convs.get(itemRef(item)) ?? []) for (const m of messages.get(c.id) ?? []) if (m.kind === "said") add(m.author);
    // A note makes its writer and the people it names participants when they have write access: a note can name anyone.
    for (const n of notes.get(itemRef(item)) ?? []) for (const login of [n.from, n.to]) if (writes(item.repo, login)) add(users.get(login.toLowerCase())!.login);
    // People the question names beside the item's own (a needed-by question's dependants' starters and approvers) see it only
    // when they may answer it: write access to this repo.
    for (const login of also) if (writes(item.repo, login)) add(users.get(login.toLowerCase())!.login);
    out.set(itemRef(item), [...who.values()]);
  }
  return out;
}
