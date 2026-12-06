import type { OrchestraDetail, Task } from "@sheberhana/shared";
import { t } from "@/i18n";

/** Что можно делать на экране итога (последняя сборка). */
export type SummaryAccess = {
  /** Правки ролей: итог готов к правке (`summary`) и не собирается. */
  edit: boolean;
  /** «Пересобрать чат»: `summary` или `failed`, итог не собирается. */
  rebuild: boolean;
  /** «Запустить рой»: `summary` и итог собран (`ready`). */
  launch: boolean;
  /** Почему действий нет или они ограничены; null — всё доступно. */
  note: string | null;
};

export function summaryAccess(detail: OrchestraDetail): SummaryAccess {
  const { status } = detail.orchestra;
  const running = detail.result.state === "running";
  const edit = status === "summary" && !running;
  const rebuild = (status === "summary" || status === "failed") && !running;
  const launch = status === "summary" && detail.result.state === "ready";
  let note: string | null = null;
  if (running) note = t("Итог собирается — правки и действия станут доступны, когда он будет готов.");
  else if (status === "running" || status === "paused") note = t("Чат ещё идёт — итога пока нет. Экран только для просмотра.");
  else if (status === "failed") note = t("Оркестр завершился сбоем: можно только пересобрать чат.");
  else if (status === "approved" || status === "swarm") note = t("Итог одобрен и передан рою — экран только для просмотра.");
  else if (status === "done") note = t("Рой закончил работу — экран только для просмотра.");
  else if (status === "stopped") note = t("Оркестр остановлен — экран только для просмотра.");
  else if (!launch) note = t("Итог ещё не собран в задачи — «Запустить рой» станет доступен после сборки.");
  return { edit, rebuild, launch, note };
}

/** Подзадачи плана — те, что уйдут исполнителям (у главной задачи нет родителя). */
export function swarmTaskCount(tasks: Pick<Task, "parent_id">[]): number {
  return tasks.filter((task) => task.parent_id !== undefined).length;
}

/**
 * Ошибки плана из ответа 409 «Запустить рой»: «План №5 утверждён не целиком: A: x; B: y» → ["A: x", "B: y"].
 * Без перечня — одна строка с текстом целиком.
 */
export function planErrors(message: string): string[] {
  const m = /не целиком:\s*([\s\S]+)$/.exec(message);
  if (!m) return [message];
  const items = m[1]!
    .split(/;\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : [message];
}
