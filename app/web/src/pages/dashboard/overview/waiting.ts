import type { DashboardProject } from "@sheberhana/shared";

/**
 * Сколько пунктов «ждёт меня» по всем проектам — сумма `projects[].waiting`.
 * Плитка панели и счётчик меню берут это число; `totals.waiting` — число проектов, не пунктов.
 * Отдельный модуль: меню импортирует его без блоков панели.
 */
export function waitingTotal(projects: DashboardProject[]): number {
  return projects.reduce((sum, p) => sum + p.waiting, 0);
}
