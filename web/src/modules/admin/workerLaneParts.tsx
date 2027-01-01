// A repo's worker-claim opt-in: whether work tokens may take its items (the worker_claim tool). Off by default; the switch is
// shown to whoever may flip the repo's other switches, and everyone else reads the state.
import { useApi } from "../../api/client";
import type { TrackedRepo } from "../../api/types";
import { Badge } from "../../ui/atoms/Badge";
import { Switch } from "../../ui/atoms/Switch";
import { Block } from "../../ui/molecules/Block";
import type { Write } from "./repoParts";
import { t } from "../../../../src/i18n/index.ts";

export function WorkerLane({ r, write }: { r: TrackedRepo; write: Write }) {
  const api = useApi();
  const patch = (workerLane: boolean) => (): Partial<TrackedRepo> => ({ workerLane });
  return (
    <Block className="mt-4" flush title={t("Worker claims")}>
      <div className="flex items-center gap-x-4 gap-y-2 border-b border-line px-4 py-3 last:border-0">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{t("Let work tokens claim items")}</div>
          <div className="text-sm text-ink/60">{t("A work token may take this repo's items with worker_claim. Off: no claim is taken, and nothing else changes.")}</div>
        </div>
        {r.canManage ? (
          <Switch on={r.workerLane} label={t("Let work tokens claim items")} onChange={(on) => void write.run(`worker-lane:${r.name}`, () => api.repoAdmin.setWorkerLane(r.name, on), { repo: r.name, patch: patch(on) })} />
        ) : (
          <Badge tone={r.workerLane ? "ok" : "neutral"}>{r.workerLane ? t("On") : t("Off")}</Badge>
        )}
      </div>
    </Block>
  );
}
