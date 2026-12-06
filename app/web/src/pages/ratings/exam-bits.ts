import { t } from "@/i18n";
import type { Complexity, ComplexityUsage, Exam, ExamItem, ExamStatus, Model } from "@sheberhana/shared";

// Общее для блока экзаменов на «Рейтинге», страницы экзамена и подсказок на «Модели по сложности».

export const EXAM_STATUS_LABEL: Record<ExamStatus, string> = {
  running: t("идёт"),
  finished: t("закончен"),
  stopped: t("остановлен"),
  failed: t("сбой"),
};

/** «9 из 10 обычных»: сложность во множественном числе родительного падежа. */
export const COMPLEXITY_OF_MANY: Record<Complexity, string> = {
  easy: t("лёгких"),
  normal: t("обычных"),
  hard: t("сложных"),
};

/** Имя модели для человека: название из справочника моделей, иначе её идентификатор. */
export function modelLabel(models: readonly Model[] | undefined, modelId: string): string {
  return models?.find((m) => m.model_id === modelId)?.name ?? modelId;
}

/** Прогнанные задачи экзамена (прошла, не прошла или сбой) — ждущие и пропущенные не в счёт. */
export const ranItems = (exam: Pick<Exam, "items">): ExamItem[] =>
  exam.items.filter((i) => i.status === "done" || i.status === "error");

/** Ход экзамена: «7 из 20». */
export function examProgress(exam: Pick<Exam, "items">): string {
  return t("{done} из {total}", { done: ranItems(exam).length, total: exam.items.length });
}

export interface ExamEstimate {
  /** Средняя цена задачи этой сложности по реальным запускам проекта. */
  avg: number;
  total: number;
}

/**
 * Оценка расхода экзамена: число задач × средняя цена задачи этой сложности (пустая сложность — любая).
 * Нет задач с расходом — `null`: оценить не по чему.
 */
export function examEstimate(usage: ComplexityUsage | undefined, level: Complexity | "", size: number): ExamEstimate | null {
  const rows = (usage?.rows ?? []).filter((r) => level === "" || r.level === level);
  const tasks = rows.reduce((n, r) => n + r.tasks, 0);
  const cost = rows.reduce((n, r) => n + r.cost_usd, 0);
  if (tasks === 0 || cost <= 0 || !(size > 0)) return null;
  const avg = cost / tasks;
  return { avg, total: avg * size };
}
