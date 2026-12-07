import { useQuery } from "@tanstack/react-query";
import { getComplexityUsage, qk } from "../../api.ts";
import { tokens } from "../../format.ts";
import { t } from "@/i18n";
import { ComplexityBadge, ErrorState, LoadingState } from "@/components/app";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const HEAD = [t("Задач"), t("Готово"), t("С первого раза"), t("Повышались"), t("Запусков"), t("Токены")];

/** Разрез расхода по сложности задач — из ответа сервиса; долларов здесь нет. */
export function ComplexityReport({ project }: { project?: number }) {
  const q = useQuery({
    queryKey: qk.complexityUsage(project),
    queryFn: () => getComplexityUsage(project),
  });

  return (
    <section aria-labelledby="complexity-usage-title" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 id="complexity-usage-title" className="m-0 text-base font-semibold">
          {t("По сложности")}
        </h2>
        <span className="text-xs text-muted-foreground">{t("по всем исполнителям")}</span>
      </div>

      {q.isPending ? <LoadingState /> : null}
      {q.error ? (
        <ErrorState error={q.error} title={t("Не удалось загрузить разрез по сложности")} onRetry={() => void q.refetch()} />
      ) : null}

      {q.data ? (
        <>
          <div className="overflow-auto rounded-md border border-border">
            <table aria-label={t("По сложности")} className="w-full caption-bottom border-collapse text-ui">
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Сложность")}</TableHead>
                  {HEAD.map((h) => (
                    <TableHead key={h} className="text-right">
                      {h}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {q.data.rows.map((r) => (
                  <TableRow key={r.level}>
                    <TableCell>
                      <ComplexityBadge level={r.level} />
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{r.tasks}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.closed_tasks}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {r.first_try_share === null ? "—" : `${Math.round(r.first_try_share * 100)}%`}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{r.escalated_tasks}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.runs}</TableCell>
                    <TableCell className="text-right tabular-nums">{tokens(r.tokens)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </table>
          </div>
        </>
      ) : null}
    </section>
  );
}
