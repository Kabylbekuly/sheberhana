import { PLAN_STATUS_LABEL } from "@sheberhana/shared";
import type { PlanDetail, PlanStatus } from "@sheberhana/shared";
import { Badge } from "@/components/ui/badge";
import { plural, t } from "@/i18n";

/** Адрес списка планов проекта. */
export function plansUrl(pid: number): string {
  return `/p/${pid}/plans`;
}

/** Адрес страницы плана. */
export function planUrl(pid: number, id: number): string {
  return `/p/${pid}/plans/${id}`;
}

/** Наибольшая длина названия плана (как в `RenamePlanSchema`). */
export const PLAN_TITLE_MAX = 60;

/** Название плана; если сервис его не прислал — начало первой строки цели. */
export function planTitle(p: { id: number; title?: string; goal: string }): string {
  const own = p.title?.trim();
  if (own) return own;
  const first = (p.goal.split("\n").find((l) => l.trim()) ?? "").trim();
  if (!first) return t("План №{id}", { id: p.id });
  return first.length > PLAN_TITLE_MAX ? `${first.slice(0, PLAN_TITLE_MAX - 1).trimEnd()}…` : first;
}

/** Прогресс плана по задачам проекта: всего — задачи плана без черновиков и архива, готово — в статусе «Готово» (влитые и нет). */
export function planProgress(tasks: { plan_id?: number; status: string }[], planId: number): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const task of tasks) {
    if (task.plan_id !== planId || task.status === "draft" || task.status === "old") continue;
    total += 1;
    if (task.status === "done") done += 1;
  }
  return { done, total };
}

/** «задача / задачи / задач» по числу. */
export function tasksWord(n: number): string {
  return plural(n, "задача", "задачи", "задач");
}

const VARIANT: Record<PlanStatus, "default" | "secondary" | "destructive" | "outline"> = {
  running: "default",
  ready: "default",
  approved: "secondary",
  discarded: "secondary",
  failed: "destructive",
  stopped: "secondary",
};

/** Значок состояния плана: подпись есть всегда, цвет — дополнение. */
export function PlanStatusBadge({ status }: { status: PlanStatus }) {
  const muted = VARIANT[status] === "secondary" ? "text-muted-foreground" : undefined;
  return (
    <Badge variant={VARIANT[status]} data-status={status} className={muted}>
      {t(PLAN_STATUS_LABEL[status])}
    </Badge>
  );
}

/** Во сколько раз факт должен превысить оценку, чтобы его выделить. */
export const OVERRUN_RATIO = 1.5;

/** `5` → «5 мин». */
export function minutes(n: number): string {
  return t("{n} мин", { n });
}

/** Факт заметно больше оценки (в полтора раза и более). */
export function isOverrun(estimate: number | undefined, actual: number | undefined): boolean {
  return estimate !== undefined && actual !== undefined && estimate > 0 && actual >= estimate * OVERRUN_RATIO;
}

/**
 * «оценка 5 мин · факт 8 мин». Чего нет — того и не пишем; нет ничего — `null`.
 * `flagOverrun` — выделить факт красным, если он больше оценки в полтора раза и более (подсказка говорит то же словами).
 */
export function EstimateFact({
  estimate,
  actual,
  flagOverrun = false,
  actualTitle,
}: {
  estimate?: number;
  actual?: number;
  flagOverrun?: boolean;
  /** Подсказка к факту, когда превышения нет. */
  actualTitle?: string;
}) {
  if (estimate === undefined && actual === undefined) return null;
  const over = flagOverrun && isOverrun(estimate, actual);
  return (
    <span data-part="time" className="tabular-nums">
      {estimate !== undefined ? <span data-part="estimate">{t("оценка {time}", { time: minutes(estimate) })}</span> : null}
      {estimate !== undefined && actual !== undefined ? " · " : null}
      {actual !== undefined ? (
        <span
          data-part="actual"
          data-over={over || undefined}
          title={over ? t("Факт больше оценки в полтора раза и более") : actualTitle}
          className={over ? "font-medium text-destructive" : undefined}
        >
          {t("факт {time}", { time: minutes(actual) })}
        </span>
      ) : null}
    </span>
  );
}

/** Четыре шага плана: от цели до задач на доске. */
export const PLAN_STEPS = [
  { title: t("Вы пишете цель"), text: t("Что должно измениться и зачем") },
  { title: t("Lead предлагает задачи"), text: t("Читает репозиторий и базу знаний") },
  { title: t("Вы проверяете и утверждаете"), text: t("Правите черновики, потом утверждаете") },
  { title: t("Задачи уходят на доску"), text: t("Появляются в «Новых», их берут исполнители") },
] as const;

/** Номер текущего шага (1–4) или null, если план отклонён. */
export function planStep(status: PlanStatus): number | null {
  switch (status) {
    case "running":
    case "failed":
    case "stopped":
      return 2;
    case "ready":
      return 3;
    case "approved":
      return 4;
    default:
      return null;
  }
}

/** Что происходит с планом и что нужно от владельца — простыми словами. */
export const PLAN_STATUS_HINT: Record<PlanStatus, string> = {
  running: t("Lead читает проект и пишет задачи. От вас ничего не нужно."),
  ready: t("Черновики задач готовы. Проверьте их и утвердите — тогда они попадут на доску."),
  approved: t("Задачи уже на доске в «Новых». От вас ничего не нужно."),
  discarded: t("План отклонён, его задачи не попали на доску."),
  failed: t("Планирование не удалось. Посмотрите причину и запустите новый план."),
  stopped: t("Планирование остановлено. Посмотрите причину и при необходимости запустите новый план."),
};

/** Единственное следующее действие по состоянию плана. */
export function planNext(status: PlanStatus, pid: number, id: number): { label: string; to: string } | null {
  switch (status) {
    case "running":
      return { label: t("Смотреть ход"), to: planUrl(pid, id) };
    case "ready":
      return { label: t("Проверить и утвердить"), to: planUrl(pid, id) };
    case "approved":
      return { label: t("Открыть задачи на доске"), to: `/p/${pid}` };
    case "failed":
    case "stopped":
      return { label: t("Посмотреть причину"), to: planUrl(pid, id) };
    default:
      return null;
  }
}

/** Полоса шагов; `current` — номер текущего шага (подсвечен и помечен для скринридера). */
export function PlanSteps({ current, label = t("Шаги плана") }: { current: number | null; label?: string }) {
  return (
    <ol className="m-0 grid list-none grid-cols-1 gap-2 p-0 sm:grid-cols-2 lg:grid-cols-4" aria-label={label}>
      {PLAN_STEPS.map((s, i) => {
        const n = i + 1;
        const on = current === n;
        return (
          <li
            key={n}
            data-step={n}
            data-current={on || undefined}
            aria-current={on ? "step" : undefined}
            className={
              "flex flex-col gap-0.5 rounded-md border p-2 text-sm " +
              (on ? "border-primary bg-primary/5" : "border-border text-muted-foreground")
            }
          >
            <span className={on ? "font-medium text-foreground" : "font-medium"}>
              {n}. {s.title}
            </span>
            <span className="text-xs">{s.text}</span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Ширина плана и пересечения файлов — словами сервиса: «параллельно: до N задач, уровней: K» и предупреждения
 * `scope_overlap` (какие задачи делят файлы и потому пойдут по очереди). Нечего показать — ничего не рисует.
 */
export function PlanWidth({
  detail,
  className,
  overlaps: withOverlaps = true,
}: {
  detail: Pick<PlanDetail, "parallelism" | "issues">;
  className?: string;
  /** false — только строка ширины: пересечения уже показаны рядом (на странице плана — в «Проверках плана»). */
  overlaps?: boolean;
}) {
  const overlaps = withOverlaps ? detail.issues.filter((i) => i.kind === "scope_overlap") : [];
  if (!detail.parallelism && overlaps.length === 0) return null;
  return (
    <div data-part="plan-width" className={"flex min-w-0 flex-col gap-1 text-sm " + (className ?? "")}>
      {detail.parallelism ? (
        <p
          className="m-0 tabular-nums"
          data-part="plan-width-text"
          title={t("Сколько задач плана можно вести одновременно: по зависимостям и без пересечения файлов")}
        >
          {detail.parallelism.text}
        </p>
      ) : null}
      {overlaps.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs text-warning" aria-label={t("Пересечения файлов")}>
          {overlaps.map((it, i) => (
            <li key={i} data-part="plan-width-overlap" className="[overflow-wrap:anywhere]">
              {it.text} <span className="font-mono text-muted-foreground">{it.task_ids.join(", ")}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
