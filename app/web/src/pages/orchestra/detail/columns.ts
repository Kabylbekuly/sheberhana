import type { OrchestraDetail } from "@sheberhana/shared";
import { t } from "@/i18n";

/**
 * Общий интерфейс колонок страницы оркестра (команда, чат, итог).
 * `readOnly` — открыта не последняя сборка (`?build=N`): только просмотр, без действий.
 */
export type ColumnProps = { pid: number; detail: OrchestraDetail; readOnly: boolean };

/** Заголовки колонок: они же подписи областей страницы. */
export const COLUMN_TITLE = {
  get team() { return t("Команда"); },
  get chat() { return t("Чат"); },
  get result() { return t("Итог"); },
} as const;
