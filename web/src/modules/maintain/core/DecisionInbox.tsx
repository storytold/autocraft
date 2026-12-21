import { useId, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { t } from "../../../../../src/i18n/index.ts";
import { useApi } from "../../../api/client";
import type { HomeResponse, InboxEntry, SnoozeBody } from "../../../api/v2";
import { repoLabel } from "../../../lib/links";
import { when, zoneName } from "../../../lib/format";
import { Button } from "../../../ui/atoms/Button";
import { EmptyState } from "../../../ui/atoms/EmptyState";
import { Select } from "../../../ui/atoms/Select";
import { ItemRef } from "../../../ui/molecules/ItemRef";
import { RowList } from "../../../ui/molecules/RowList";
import { Section } from "../../../ui/molecules/Section";
import { DecisionHistory } from "./DecisionHistory";
import { StateLine } from "./StateLine";

type DecisionOrder = "oldest" | "impact";

function localTomorrow() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toISOString();
}

const wakeTime = (at: string) => t("{date} {zone}", { date: when(at), zone: zoneName(at) });

export function DecisionInbox({ inbox, snoozed, order, onOrder }: Pick<HomeResponse, "inbox" | "snoozed"> & {
  order: DecisionOrder; onOrder: (order: DecisionOrder) => void;
}) {
  const api = useApi();
  const cache = useQueryClient();
  const sortId = useId();
  const sort = useRef<HTMLSelectElement>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const change = async (row: InboxEntry, body: SnoozeBody, button: HTMLButtonElement) => {
    const { repo, number } = row.item;
    setBusy(row.question.id);
    setMessage("");
    setError("");
    try {
      const result = await api.v2.snooze(repo, number, body);
      if (document.activeElement === button || (!button.isConnected && document.activeElement === document.body)) sort.current?.focus();
      setMessage(result.until
        ? t("Decision snoozed until {time}.", { time: wakeTime(result.until) })
        : t("Decision returned to your inbox."));
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not update the snooze."));
    } finally {
      await Promise.all(["v2:home", "v2:items:", "maintain-asked"].map((prefix) =>
        cache.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith(prefix) })));
      setBusy(null);
    }
  };

  const renderRow = (r: InboxEntry | HomeResponse["snoozed"][number]) => {
    const item = repoLabel(r.item.repo) + "#" + r.item.number;
    const snooze = "until" in r ? r : null;
    const label = snooze ? t("Undo snooze") : t("Snooze until tomorrow");
    return (
      <li key={r.question.id} className="flex flex-col gap-1 px-3 py-2.5">
        <ItemRef repo={r.item.repo} number={r.item.number} title={r.title} github={false} className="w-auto flex-none" />
        <StateLine s={r} />
        <DecisionHistory prior={r.question.prior} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          {r.blockedPrs > 0 && <span>{r.blockedPrs === 1 ? t("1 pull request waiting on this item") : t("{n} pull requests waiting on this item", { n: r.blockedPrs })}</span>}
          {snooze && <time dateTime={snooze.until}>{t("Returns {time}", { time: wakeTime(snooze.until) })}</time>}
          <Button size="sm" className="max-md:h-11" aria-label={t("{action} for {item}", { action: label, item })}
            aria-disabled={busy !== null} onClick={(e) => {
              if (busy !== null) return;
              const action = snooze ? { until: null, generation: snooze.generation } : { until: localTomorrow() };
              void change(r, { question: r.question.id, assignmentVersion: r.assignmentVersion, ...action }, e.currentTarget);
            }}>
            {label}
          </Button>
        </div>
      </li>
    );
  };

  return (
    <Section title={t("Needs your answer")}>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
        <label htmlFor={sortId}>{t("Decision order")}</label>
        <Select ref={sort} id={sortId} value={order} onChange={(e) => onOrder(e.target.value === "impact" ? "impact" : "oldest")}>
          <option value="oldest">{t("Oldest first")}</option>
          <option value="impact">{t("Most blocked pull requests first")}</option>
        </Select>
      </div>
      <p role="status" className="sr-only">{t("{n} decisions shown", { n: inbox.length })}</p>
      <p role="status" className={message ? "mb-2 text-sm" : "sr-only"}>{message}</p>
      {error && <p role="alert" className="mb-2 text-sm text-bad">{error}</p>}
      {inbox.length ? <RowList>{inbox.map(renderRow)}</RowList>
        : <EmptyState className="px-0 py-0 text-ink/60">{t("Nothing waits for you.")}</EmptyState>}
      {snoozed.length > 0 && (
        <details className="mt-3">
          <summary className="min-h-7 cursor-pointer py-1 text-sm font-medium">{t("Snoozed decisions ({n})", { n: snoozed.length })}</summary>
          <RowList>{snoozed.map(renderRow)}</RowList>
        </details>
      )}
    </Section>
  );
}
