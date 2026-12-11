import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApplyRuleProposalSchema } from "@sheberhana/shared";
import type { RuleProposal } from "@sheberhana/shared";
import { listModels } from "../../api/models.ts";
import { duration } from "../../format.ts";
import { t } from "@/i18n";
import { ErrorState, LoadingState } from "@/components/app";
import { Button } from "@/components/ui/button";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { modelLabel } from "../ratings/exam-bits.ts";
import { ExamSeriesDialog, ExamSeriesProgress } from "./ExamSeriesDialog.tsx";
import { applyRuleProposal, getExamReport, getRuleProposals } from "./model-area-api.ts";

const usd = (v: number) => `$${v.toFixed(2)}`;
const percent = (v: number | null) => (v === null ? "—" : `${Math.round(v * 100)}%`);

/** Раздел «Модели по видам работы»: экзамен и факт рядом, предложения правил с кнопкой «Применить». */
export function ModelAreaReport({ project }: { project?: number }) {
  const client = useQueryClient();
  const [seriesOpen, setSeriesOpen] = useState(false);
  const enabled = project !== undefined;
  const report = useQuery({
    queryKey: ["model-area-report", project],
    queryFn: () => getExamReport(project as number),
    enabled,
  });
  const proposals = useQuery({
    queryKey: ["rule-proposals", project],
    queryFn: () => getRuleProposals(project as number),
    enabled,
  });
  const models = useQuery({ queryKey: ["models"], queryFn: listModels, enabled });

  const apply = useMutation({
    // разбор внутри mutationFn: синхронный throw становится ошибкой мутации
    mutationFn: async (p: RuleProposal) => {
      const body = ApplyRuleProposalSchema.parse({ area: p.area, engine: p.engine, model: p.model });
      return applyRuleProposal(project as number, body);
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ["rule-proposals", project] }),
        client.invalidateQueries({ queryKey: ["model-area-report", project] }),
      ]),
  });

  const label = (id: string) => modelLabel(models.data, id);

  return (
    <section aria-labelledby="model-area-title" className="flex flex-col gap-3">
      <h2 id="model-area-title" className="m-0 text-base font-semibold">
        {t("Модели по видам работы")}
      </h2>
      {enabled ? (
        <div className="flex flex-col gap-2">
          <div>
            <Button type="button" size="sm" variant="outline" onClick={() => setSeriesOpen(true)}>
              {t("Серия экзаменов")}
            </Button>
          </div>
          {!seriesOpen ? <ExamSeriesProgress project={project} /> : null}
          <ExamSeriesDialog
            project={project}
            areas={[...new Set((report.data ?? []).map((r) => r.area))]}
            open={seriesOpen}
            onOpenChange={setSeriesOpen}
          />
        </div>
      ) : null}
      {!enabled ? (
        <p className="m-0 text-sm text-muted-foreground">{t("Выберите проект, чтобы увидеть модели по видам работы.")}</p>
      ) : null}
      {enabled && report.isPending ? <LoadingState /> : null}
      {report.error ? (
        <ErrorState error={report.error} title={t("Не удалось загрузить отчёт по моделям")} onRetry={() => void report.refetch()} />
      ) : null}
      {report.data && report.data.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">{t("Экзаменов и задач по видам работы пока нет.")}</p>
      ) : null}
      {report.data && report.data.length > 0 ? (
        <div className="overflow-auto rounded-md border border-border">
          <table aria-label={t("Вид работы × модель")} className="w-full caption-bottom border-collapse text-ui">
            <TableHeader>
              <TableRow>
                <TableHead>{t("Вид работы")}</TableHead>
                <TableHead>{t("Модель")}</TableHead>
                <TableHead className="text-right">{t("Экзамен: прошло")}</TableHead>
                <TableHead className="text-right">{t("Совпадение файлов")}</TableHead>
                <TableHead className="text-right">{t("Экзамен: цена")}</TableHead>
                <TableHead className="text-right">{t("Экзамен: время")}</TableHead>
                <TableHead className="text-right">{t("Факт: задач")}</TableHead>
                <TableHead className="text-right">{t("Факт: возвраты")}</TableHead>
                <TableHead className="text-right">{t("Факт: цена")}</TableHead>
                <TableHead className="text-right">{t("Факт: время")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {report.data.map((r) => (
                <TableRow key={`${r.area}/${r.engine}/${r.model}`}>
                  <TableCell>{r.area}</TableCell>
                  <TableCell>{label(r.model)}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {r.exam ? `${r.exam.passed} ${t("из")} ${r.exam.total}` : "—"}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{r.exam ? percent(r.exam.avg_file_match) : "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.exam ? usd(r.exam.avg_cost_usd) : "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.exam ? duration(r.exam.avg_seconds) : "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.real ? r.real.tasks : "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.real ? r.real.avg_returns.toFixed(1) : "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.real ? usd(r.real.avg_cost_usd) : "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.real ? duration(r.real.avg_seconds) : "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </table>
        </div>
      ) : null}

      {proposals.data && proposals.data.length > 0 ? (
        <div className="flex flex-col gap-2">
          <h3 className="m-0 text-sm font-semibold">{t("Предложения правил")}</h3>
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {proposals.data.map((p) => (
              <li key={`${p.area}/${p.engine}/${p.model}`} className="flex flex-wrap items-center gap-3 rounded-md border border-border p-3">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-sm font-medium">
                    {p.area} → {label(p.model)}
                  </span>
                  <span className="text-xs text-muted-foreground">{p.reason}</span>
                </div>
                <Button type="button" size="sm" disabled={apply.isPending} onClick={() => apply.mutate(p)}>
                  {t("Применить")}
                </Button>
              </li>
            ))}
          </ul>
          {apply.error ? <ErrorState error={apply.error} title={t("Не удалось применить правило")} /> : null}
        </div>
      ) : null}
    </section>
  );
}
