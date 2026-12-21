import { useQueryClient } from "@tanstack/react-query";
import { Fragment, useEffect, useRef, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { t } from "../../../../../src/i18n/index.ts";
import { useQuery } from "../../../api/client";
import { usePageProject } from "../../../api/scope";
import type { ItemKey, MergeBottleneck } from "../../../api/v2";
import { span, when } from "../../../lib/format";
import { itemPath, repoLabel } from "../../../lib/links";
import { addedStaff } from "../../../registry/permissions";
import { useUser } from "../../../shell/UserContext";
import { useNow } from "../../../lib/useNow";
import { ErrorLine } from "../../../ui/atoms/ErrorLine";
import { Select } from "../../../ui/atoms/Select";
import { DisclosurePanel } from "../../../ui/molecules/DisclosurePanel";

export function MergeViews({ children }: { children: ReactNode }) {
  const [params, set] = useSearchParams();
  const active = params.get("view") === "bottlenecks";
  return (
    <>
      <div role="group" aria-label={t("Merge train view")} className="flex flex-wrap gap-1">
        <button type="button" className="chip max-md:h-11" aria-pressed={!active} data-active={!active}
          onClick={() => set((p) => { p.delete("view"); p.delete("affected"); return p; })}>{t("Queue")}</button>
        <button type="button" className="chip max-md:h-11" aria-pressed={active} data-active={active}
          onClick={() => set((p) => { p.set("view", "bottlenecks"); return p; })}>{t("Bottlenecks")}</button>
      </div>
      {active ? <Bottlenecks /> : children}
    </>
  );
}

const name = (k: ItemKey) => `${repoLabel(k.repo)}#${k.number}`;
const link = "inline-flex min-h-6 items-center rounded text-accent-ink underline underline-offset-2 focus-visible:outline focus-visible:outline-2";

function Action({ group: g }: { group: MergeBottleneck }) {
  const user = useUser();
  if (g.action === "runner") return addedStaff(user)
    ? <Link className={link} to="/connect">{t("Task Runners")}</Link>
    : <Link className={link} to="/items?q=wait%3Arunner">{t("Items waiting for runners")}</Link>;
  if (g.action === "main-ci") return <Link className={link} to="/main-ci">{t("Main CI")}</Link>;
  if (g.action === "train" && g.repo) return <Link className={link} to={`/merge-train?repo=${encodeURIComponent(g.repo)}`}>{t("View train")}</Link>;
  if (!g.target) return null;
  const path = itemPath(g.target.repo, g.target.number);
  return <Link className={link} to={g.kind === "ci" ? `${path}?tab=github` : path}>
    {g.kind === "decision" ? t("View decision") : g.kind === "ci" ? t("View checks") : t("View item")}
  </Link>;
}

function Group({ group: g, now, title }: { group: MergeBottleneck; now: number; title: ReactNode }) {
  const n = g.affected.length;
  return (
    <DisclosurePanel className="[overflow-wrap:anywhere]"
      title={title}
      summary={<span className="num text-ink">
        <strong>{n === 1 ? t("1 PR") : t("{n} PRs", { n })}</strong>
        <span className="block">{g.oldest ? t("Oldest wait {duration}", { duration: span(now - Date.parse(g.oldest)) }) : t("Wait time unknown")}</span>
      </span>}>
      <ul className="divide-y divide-line px-4 text-sm">
        {g.affected.map(({ item, since, chain }) => (
          <li key={name(item)} className="flex flex-wrap items-center gap-x-2 py-2">
            <Link className={link} to={itemPath(item.repo, item.number)}>{name(item)}</Link>
            {chain.map((k, i) => (
              <Fragment key={i}>
                <span aria-hidden>→</span><span className="sr-only">{t("waits for")}</span>
                <Link className={link} to={itemPath(k.repo, k.number)}>{name(k)}</Link>
              </Fragment>
            ))}
            <span className="num ml-auto text-xs text-ink/80">
              {since ? <time dateTime={since} title={when(since)}>{span(now - Date.parse(since))}</time> : t("Wait time unknown")}
            </span>
          </li>
        ))}
      </ul>
      {(g.action || g.target) && <div className="border-t border-line px-4 py-2 text-sm"><Action group={g} /></div>}
    </DisclosurePanel>
  );
}

function Bottlenecks() {
  const now = useNow(60_000);
  const [params, set] = useSearchParams();
  const repo = params.get("affected") ?? "";
  const project = usePageProject();
  const { data: visibleRepos, error: reposError } = useQuery("repos", (a) => a.repos(), { project: null });
  const key = `v2:bottlenecks:${repo}`;
  const qc = useQueryClient();
  // Remember the filter, leaving its repository list in the cache that visibility changes reset.
  const lastGraphKey = useRef(new Map<string | null, string>());
  const { data, error, loading } = useQuery(key, async (a) => {
    // Start the remaining lifetime at request start to account for transit and a different server clock.
    const requestedAt = Date.now();
    const graph = await a.v2.bottlenecks(repo || undefined);
    return { groups: graph.groups, repos: graph.repos, expiresAt: graph.quietGrantMs == null ? null : requestedAt + graph.quietGrantMs };
  }, { keepPreviousData: false });
  useEffect(() => {
    if (data) lastGraphKey.current.set(project, key);
    if (!data || data.expiresAt === null) return;
    const queryKey = [key, project];
    const expiresAt = data.expiresAt;
    let timer: ReturnType<typeof setTimeout>;
    const expire = () => {
      clearTimeout(timer);
      const remaining = expiresAt - Date.now();
      if (remaining > 0) timer = setTimeout(expire, remaining);
      else if (qc.getQueryData(queryKey) === data) void qc.resetQueries({ queryKey, exact: true });
    };
    expire();
    document.addEventListener("visibilitychange", expire);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", expire);
    };
  }, [data, key, project, qc]);
  const graph = data && (data.expiresAt === null || data.expiresAt > Date.now()) ? data : undefined;
  const lastKey = lastGraphKey.current.get(project);
  const cachedGraphRepos = lastKey ? qc.getQueryData<typeof data>([lastKey, project])?.repos : undefined;
  const listedRepos = (reposError ? undefined : visibleRepos) ?? data?.repos ?? cachedGraphRepos ?? visibleRepos;
  const repos = project && listedRepos?.includes(project) ? [project] : listedRepos ?? [];
  const titleCounts = new Map<string, number>();
  const groups = (graph?.groups ?? []).map((group) => {
    const reason = t(group.reason);
    const subject = group.target ? name(group.target) : group.repo ? repoLabel(group.repo) : null;
    const title = subject ? `${reason} · ${subject}` : reason;
    titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
    return { group, reason, subject, title };
  });
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-[12rem] flex-1 text-sm text-ink/80">{t("Recorded waits before and after queue entry, ranked by the number of pull requests affected. Arrows point to the item each PR waits for.")}</p>
        <Select aria-label={t("Affected repository")} value={repo} onChange={(e) => {
          const value = e.target.value;
          set((p) => { if (value) p.set("affected", value); else p.delete("affected"); return p; }, { replace: true });
        }}>
          <option value="">{t("All repos")}</option>
          {repos.map((r) => <option key={r} value={r}>{repoLabel(r)}</option>)}
          {repo && !repos.includes(repo) && <option value={repo}>{t("Repository unavailable")}</option>}
        </Select>
      </div>
      {error && <ErrorLine error={t("Could not refresh merge bottlenecks: {error}", { error: error.message })} />}
      <div role="status" className="text-sm">
        {loading ? t("Loading bottlenecks…") : graph && (graph.groups.length === 0 ? t("No merge bottlenecks recorded.")
          : graph.groups.length === 1 ? t("1 bottleneck") : t("{n} bottlenecks", { n: graph.groups.length }))}
      </div>
      {groups.map(({ group, reason, subject, title }) => {
        const first = group.affected[0]!.item;
        const pr = name(first);
        return <Group key={group.id} group={group} now={now} title={<>
          {reason}
          {subject && <span className="font-normal"> · {subject}</span>}
          {titleCounts.get(title)! > 1 && <span className="font-normal"> · {pr}</span>}
        </>} />;
      })}
    </>
  );
}
