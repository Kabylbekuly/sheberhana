import { useQueries } from "@tanstack/react-query";
import { Link } from "react-router";
import { decisionLabel } from "@sheberhana/shared";
import type { Decision } from "@sheberhana/shared";

import { InlineError, LoadingState } from "@/components/app";
import { t } from "@/i18n";
import { isFreeScope } from "@sheberhana/shared";
import { listDecisions, qk } from "../../api.ts";
import { decisionUrl } from "../decisions/labels.tsx";

/**
 * «Решения по этим файлам»: принятые решения, пересекающиеся со scope задачи. Сервис фильтрует по одному пути
 * (решения, чья область его касается, и решения на весь проект), поэтому спрашиваем по пути scope и склеиваем.
 * Нет путей (свободный scope) — блока нет.
 */
export function TaskDecisions({ pid, scope }: { pid: number; scope: string[] }) {
  const paths = isFreeScope(scope) ? [] : scope.map((s) => s.trim()).filter(Boolean);
  const results = useQueries({
    queries: paths.map((path) => ({
      queryKey: qk.decisionList(pid, { status: ["accepted"], path }),
      queryFn: () => listDecisions(pid, { status: ["accepted"], path }),
    })),
  });
  if (paths.length === 0) return null;
  const failed = results.find((r) => r.isError);
  if (results.some((r) => r.isPending)) return <LoadingState rows={1} text={t("решения…")} />;
  if (failed) return <InlineError error={failed.error} title={t("Решения по этим файлам не загрузились")} />;
  const seen = new Map<number, Decision>();
  for (const r of results) for (const d of r.data ?? []) seen.set(d.num, d);
  const items = [...seen.values()].sort((a, b) => b.num - a.num);
  if (items.length === 0) return null;
  return (
    <section aria-label={t("Решения по этим файлам")} data-part="task-decisions" className="mt-4 flex flex-col gap-2">
      <h3 className="m-0 text-sm font-semibold">{t("Решения по этим файлам")}</h3>
      <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
        {items.map((d) => (
          <li key={d.num} className="flex flex-wrap gap-x-2">
            <Link to={decisionUrl(pid, d.num)} className="underline">
              {decisionLabel(d)}
            </Link>
            <span className="[overflow-wrap:anywhere]">{d.title}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
