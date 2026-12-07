import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCwIcon } from "lucide-react";
import { COST_DRIFT_PCT, type CostDrift } from "@sheberhana/shared";
import { getUsageReconcile, qk, reconcileUsage } from "../../api.ts";
import { ago, money } from "../../format.ts";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { EmptyState, ErrorState, InlineError, LoadingState } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

/** Порог расхождения в процентах, выше которого строка выделяется (общий с сервисом). */
export const DIVERGENCE_THRESHOLD = COST_DRIFT_PCT;

/** День `YYYY-MM-DD` → `DD.MM.YYYY`. */
function formatDay(day: string): string {
  const [y, m, d] = day.split("-");
  return y && m && d ? `${d}.${m}.${y}` : day;
}

/** Плашка «цена дня расходится с ccusage» над таблицей сверки. */
function DriftBanner({ drift }: { drift: CostDrift }) {
  const pct = drift.diff_pct === null ? t("у ccusage $0") : formatDiffPct(drift.diff_pct);
  return (
    <div
      role="status"
      data-slot="cost-drift"
      className="flex flex-col gap-1 rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-sm text-warning"
    >
      <p className="m-0 font-semibold">
        {t("Цена {day} расходится с ccusage: у нас {ours}, ccusage {theirs} ({pct})", {
          day: formatDay(drift.day),
          ours: money(drift.ours_usd),
          theirs: money(drift.ccusage_usd),
          pct,
        })}
      </p>
      <p className="m-0 text-xs text-muted-foreground">
        {drift.engine} · {t("проверено {when}", { when: ago(drift.checked) })}
      </p>
    </div>
  );
}

/** Расхождение больше 10% по модулю. */
export function isDivergent(diffPct: number | null): boolean {
  return diffPct !== null && Math.abs(diffPct) > DIVERGENCE_THRESHOLD;
}

/** Расхождение в процентах: `+12,5%`, `−15%`, `0%`, `null` → `—`. */
export function formatDiffPct(diffPct: number | null): string {
  if (diffPct === null) return "—";
  if (diffPct === 0) return "0%";
  const abs = Math.abs(diffPct);
  const num = Number.isInteger(abs) ? String(abs) : abs.toFixed(1).replace(".", ",");
  return `${diffPct > 0 ? "+" : "−"}${num}%`;
}

/** Блок «Сверка с ccusage» на странице «Расход». */
export function UsageReconcile() {
  const client = useQueryClient();
  const q = useQuery({
    queryKey: qk.usageReconcile(),
    queryFn: getUsageReconcile,
  });

  const run = useMutation({
    mutationFn: reconcileUsage,
    onSuccess: (data) => {
      client.setQueryData(qk.usageReconcile(), data);
    },
  });

  const rows = q.data?.available ? (q.data.rows ?? []) : [];
  const lastChecked = rows.reduce<string | null>((max, r) => (max === null || r.checked > max ? r.checked : max), null);

  return (
    <section aria-labelledby="usage-reconcile-title" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 id="usage-reconcile-title" className="m-0 text-base font-semibold">
            {t("Сверка с ccusage")}
          </h2>
          {lastChecked ? <span className="text-xs text-muted-foreground">{t("проверено {when}", { when: ago(lastChecked) })}</span> : null}
        </div>
        {q.data?.available ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={run.isPending}
            aria-busy={run.isPending || undefined}
            onClick={() => run.mutate()}
          >
            <RefreshCwIcon
              aria-hidden="true"
              className={cn("size-3.5", run.isPending && "animate-spin motion-reduce:animate-none")}
            />
            {run.isPending ? t("Сверка…") : t("Сверить сейчас")}
          </Button>
        ) : null}
      </div>

      {q.isPending ? <LoadingState /> : null}
      {q.error ? (
        <ErrorState error={q.error} title={t("Не удалось загрузить сверку с ccusage")} onRetry={() => void q.refetch()} />
      ) : null}
      {run.error ? <InlineError error={run.error} title={t("Не удалось сверить расход с ccusage")} /> : null}
      {q.data?.available && q.data.drift ? <DriftBanner drift={q.data.drift} /> : null}

      {q.data ? (
        !q.data.available ? (
          <p className="m-0 text-sm text-muted-foreground">{t("ccusage не установлен")}</p>
        ) : rows.length === 0 ? (
          <EmptyState
            title={t("сверки пока нет")}
            description={t("Нажмите «Сверить сейчас», чтобы сравнить наш расход с ccusage.")}
          />
        ) : (
          <div className="overflow-auto rounded-md border border-border">
            <table aria-label={t("Сверка с ccusage")} className="w-full caption-bottom border-collapse text-ui">
              <TableHeader>
                <TableRow>
                  <TableHead>{t("День")}</TableHead>
                  <TableHead>{t("Движок")}</TableHead>
                  <TableHead className="text-right">{t("Наш итог")}</TableHead>
                  <TableHead className="text-right">{t("Итог ccusage")}</TableHead>
                  <TableHead className="text-right">{t("Расхождение")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => {
                  const high = isDivergent(r.diff_pct);
                  const diffText = formatDiffPct(r.diff_pct);
                  return (
                    <TableRow
                      key={`${r.day}:${r.engine}`}
                      data-divergent={high ? "" : undefined}
                      className={cn(high && "bg-warning/10")}
                    >
                      <TableCell className="font-mono text-xs">{r.day}</TableCell>
                      <TableCell>{r.engine}</TableCell>
                      <TableCell className="text-right tabular-nums">{money(r.ours_usd)}</TableCell>
                      <TableCell className="text-right tabular-nums">{money(r.ccusage_usd)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {high ? (
                          <Badge
                            variant="outline"
                            className="border-warning/40 bg-warning/15 font-mono text-xs font-semibold text-warning"
                          >
                            {diffText}
                          </Badge>
                        ) : (
                          <span className="text-muted-foreground">{diffText}</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </table>
          </div>
        )
      ) : null}
    </section>
  );
}
