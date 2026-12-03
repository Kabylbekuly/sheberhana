import type { OrchestraDetail } from "@sheberhana/shared";

/**
 * Общий интерфейс колонок страницы оркестра (команда, чат, итог).
 * `readOnly` — открыта не последняя сборка (`?build=N`): только просмотр, без действий.
 */
export type ColumnProps = { pid: number; detail: OrchestraDetail; readOnly: boolean };

/** Заголовки колонок: они же подписи областей страницы. */
export const COLUMN_TITLE = {
  team: "Команда",
  chat: "Чат",
  result: "Итог",
} as const;
