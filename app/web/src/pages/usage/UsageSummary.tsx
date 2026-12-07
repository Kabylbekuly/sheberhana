import type { UsageOverview } from "@sheberhana/shared";
import { t } from "@/i18n";

/** Заглушка блока сводки на странице «Расход»: наполнение — задачами эпика SPR-74. */
export function UsageSummary({ data }: { data: UsageOverview }) {
  return <section aria-label={t("Сводка расхода")} />;
}
