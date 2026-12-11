import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import type { AgentStats as AgentStatsData, AgentStatsRow, UsagePeriod } from "@sheberhana/shared";
import { duration, pct } from "../../format.ts";
import { t } from "@/i18n";
import { ErrorState, LoadingState } from "@/components/app";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getAgentStats } from "./agent-stats-api.ts";

/** Доля секунд от суммы работы, ожидания и простоя строки — в процентах. */
function share(row: AgentStatsRow, part: number): string {
  const total = row.work_s + row.wait_s + row.idle_s;
  return total > 0 ? pct((part / total) * 100) : "—";
}

function TimeTable({ label, first, rows }: { label: string; first: string; rows: AgentStatsRow[] }) {
  return (
    <div className="overflow-auto rounded-md border border-border">
      <table aria-label={label} className="w-full caption-bottom border-collapse text-ui">
        <TableHeader>
          <TableRow>
            <TableHead>{first}</TableHead>
            <TableHead className="text-right">{t("Запусков")}</TableHead>
            <TableHead className="text-right">{t("Работа")}</TableHead>
            <TableHead className="text-right">{t("Ожидание")}</TableHead>
            <TableHead className="text-right">{t("Простой")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={r.key}>
              <TableCell>{r.key}</TableCell>
              <TableCell className="text-right tabular-nums">{r.runs}</TableCell>
              <TableCell className="text-right tabular-nums">
                {duration(r.work_s)} · {share(r, r.work_s)}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {duration(r.wait_s)} · {share(r, r.wait_s)}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {duration(r.idle_s)} · {share(r, r.idle_s)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </table>
    </div>
  );
}

/**
 * Сессии агентов: время работы, ожидания и простоя по агентам и движкам, цена задачи по виду работы.
 * Блок свёрнут: запрос уходит только после раскрытия.
 */
export function AgentStats({ period, project }: { period: UsagePeriod; project?: number }) {
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: ["usage", "agent-stats", period, project ?? null],
    queryFn: () => getAgentStats(period, project),
    enabled: open,
  });

  return (
    <section aria-labelledby="agent-stats-title" className="flex flex-col gap-3">
      <h2 id="agent-stats-title" className="m-0 text-base font-semibold">
        <button
          type="button"
          aria-expanded={open}
          aria-controls="agent-stats-body"
          className="inline-flex items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          onClick={() => setOpen((v) => !v)}
        >
          {open ? (
            <ChevronDownIcon aria-hidden="true" className="size-4" />
          ) : (
            <ChevronRightIcon aria-hidden="true" className="size-4" />
          )}
          {t("Сессии агентов")}
        </button>
      </h2>
      {open ? (
        <div id="agent-stats-body" className="flex flex-col gap-3">
          {q.isPending ? <LoadingState /> : null}
          {q.error ? (
            <ErrorState error={q.error} title={t("Не удалось загрузить сессии агентов")} onRetry={() => void q.refetch()} />
          ) : null}
          {q.data ? <AgentStatsBody data={q.data} /> : null}
        </div>
      ) : null}
    </section>
  );
}

function AgentStatsBody({ data }: { data: AgentStatsData }) {
  if (data.by_agent.length === 0 && data.by_engine.length === 0 && data.by_area.length === 0) {
    return <p className="m-0 text-sm text-muted-foreground">{t("Нет данных о сессиях за выбранный период.")}</p>;
  }
  return (
    <>
      {data.by_agent.length > 0 ? <TimeTable label={t("По агентам")} first={t("Агент")} rows={data.by_agent} /> : null}
      {data.by_engine.length > 0 ? <TimeTable label={t("По движкам")} first={t("Движок")} rows={data.by_engine} /> : null}
      {data.by_area.length > 0 ? (
        <div className="overflow-auto rounded-md border border-border">
          <table aria-label={t("Цена задачи по виду работы")} className="w-full caption-bottom border-collapse text-ui">
            <TableHeader>
              <TableRow>
                <TableHead>{t("Вид работы")}</TableHead>
                <TableHead className="text-right">{t("Задач")}</TableHead>
                <TableHead className="text-right">{t("Готово")}</TableHead>
                <TableHead className="text-right">{t("Без возврата")}</TableHead>
                <TableHead className="text-right">{t("Средняя цена")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.by_area.map((r) => (
                <TableRow key={r.area}>
                  <TableCell>{r.area}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.tasks}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.done_tasks}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {r.no_return_share === null ? "—" : pct(r.no_return_share * 100)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {r.avg_cost_usd === null ? "—" : `$${r.avg_cost_usd.toFixed(2)}`}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </table>
        </div>
      ) : null}
    </>
  );
}
