import type { Task } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { t } from "@/i18n";

/**
 * Состояние PR задачи в режиме слияния через PR. Сервис отдаёт только номер, ссылку, `pr_ready`,
 * `merged` и `pr_return_owner` — состояние выводится из них:
 * - `merged` — задача влита (PR слит на GitHub);
 * - `ready` — задача закрыта, CI зелёный и ревью одобрило (`pr_ready`);
 * - `running` — задача закрыта, PR ждёт CI или ревью;
 * - `failed` — CI упал или ревью оставило замечания: задача вернулась исполнителю.
 */
export type PrState = "running" | "failed" | "ready" | "merged";

export function prState(task: Task): PrState | null {
  if (!task.pr_number) return null;
  if (task.merged) return "merged";
  if (task.status === "done") return task.pr_ready ? "ready" : "running";
  if (task.pr_return_owner !== undefined) return "failed";
  return "running";
}

const stateLabel = (state: PrState): string => {
  switch (state) {
    case "running":
      return t("проверки идут");
    case "failed":
      return t("проверки упали или есть замечания");
    case "ready":
      return t("одобрен, готов к слиянию");
    case "merged":
      return t("влит");
  }
};

const STATE_COLOR: Record<PrState, string> = {
  running: "text-warning",
  failed: "text-destructive",
  ready: "text-success",
  merged: "text-muted-foreground",
};

/** «CI: … · ревью: …» для панели задачи. */
export function prChecks(state: PrState): string {
  switch (state) {
    case "running":
      return t("CI: идёт или ждёт ревью");
    case "failed":
      return t("CI: упал или ревью: замечания · возвращена исполнителю");
    case "ready":
      return t("CI: зелёный · ревью: одобрено");
    case "merged":
      return t("CI: зелёный · ревью: одобрено · влит");
  }
}

/** Строка панели задачи: «PR #N · CI: … · ревью: …», номер — ссылка на GitHub. */
export function PrLine({ task }: { task: Task }) {
  const state = prState(task);
  if (!state || !task.pr_number) return null;
  const num = `PR #${task.pr_number}`;
  return (
    <span data-part="pr" data-pr={state} className={cn("text-xs", STATE_COLOR[state])}>
      {task.pr_url ? (
        <a href={task.pr_url} target="_blank" rel="noreferrer" className="font-medium tabular-nums">
          {num}
        </a>
      ) : (
        <span className="font-medium tabular-nums">{num}</span>
      )}
      {` · ${prChecks(state)}`}
    </span>
  );
}

/** Значок «PR #N» — ссылка на GitHub, цвет по состоянию. */
export function PrBadge({ task, className }: { task: Task; className?: string }) {
  const state = prState(task);
  if (!state || !task.pr_number) return null;
  const label = `PR #${task.pr_number}: ${stateLabel(state)}`;
  const body = (
    <Badge variant="outline" data-pr={state} className={cn("px-1.5 font-normal tabular-nums", STATE_COLOR[state], className)}>
      PR #{task.pr_number}
    </Badge>
  );
  if (!task.pr_url) {
    return (
      <span role="img" aria-label={label} title={label} className="relative z-10 inline-flex shrink-0">
        {body}
      </span>
    );
  }
  return (
    <a
      href={task.pr_url}
      target="_blank"
      rel="noreferrer"
      aria-label={label}
      title={label}
      onClick={(e) => e.stopPropagation()}
      className="relative z-10 inline-flex shrink-0 no-underline outline-none focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-ring"
    >
      {body}
    </a>
  );
}
