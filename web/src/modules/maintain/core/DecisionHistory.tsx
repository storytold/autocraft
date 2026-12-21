import { t, tk } from "../../../../../src/i18n/index.ts";
import type { QuestionShape } from "../../../api/v2";
import { when } from "../../../lib/format";

const changes = {
  head: tk("The pull request head changed."),
  "default-head": tk("The default branch head changed."),
  base: tk("The merge base changed."),
  task: tk("A different task was recorded."),
  plan: tk("A different plan was recorded."),
  wording: tk("The question wording changed."),
  actions: tk("The offered actions changed."),
} as const;

export function DecisionHistory({ prior }: { prior: QuestionShape["prior"] }) {
  if (!prior?.length) return null;
  return (
    <details className="text-sm text-ink/80">
      <summary className="min-h-7 cursor-pointer py-1 font-medium">{t("Previous questions ({n})", { n: prior.length })}</summary>
      <ol className="space-y-3 border-l border-line-strong pl-3">
        {prior.map((p) => (
          <li key={p.id} className="space-y-1">
            <time className="block text-xs text-ink/70" dateTime={p.askedAt}>{when(p.askedAt)}</time>
            <p className="whitespace-pre-wrap break-words">{p.text}</p>
            <p className="whitespace-pre-wrap break-words">
              {p.outcome.kind === "answered"
                ? t("Answered by {login} · {answer}", { login: p.outcome.by, answer: p.outcome.text })
                : t("Withdrawn · {reason}", { reason: p.outcome.why })}
            </p>
            <p className="text-ink/70">{p.changes.length
              ? t("Since then · {changes}", { changes: p.changes.map((c) => t(changes[c])).join(" ") })
              : t("No change was recorded in the question details.")}</p>
          </li>
        ))}
      </ol>
    </details>
  );
}
