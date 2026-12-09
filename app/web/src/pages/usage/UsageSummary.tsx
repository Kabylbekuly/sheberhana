import type { UsageOverview } from "@sheberhana/shared";
import { BarChart, type BarChartDatum } from "@/components/charts";
import { Card } from "@/components/ui/card";
import { t } from "@/i18n";
import { money, parseTime, pct, tokens } from "../../format.ts";

const engineName = (e: string) => (e ? e.charAt(0).toUpperCase() + e.slice(1) : "");

/** «пт 17:00» — когда сбросится лимит. */
function resetLabel(at: string): string {
  const d = parseTime(at);
  if (Number.isNaN(d.getTime())) return at;
  const weekdays = [t("вс"), t("пн"), t("вт"), t("ср"), t("чт"), t("пт"), t("сб")];
  const p = (n: number) => String(n).padStart(2, "0");
  return `${weekdays[d.getDay()]} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** День `YYYY-MM-DD` → `DD.MM` для подписи оси X. */
function shortDay(day: string): string {
  const [, m, d] = day.split("-");
  return m && d ? `${d}.${m}` : day;
}

/** День `YYYY-MM-DD` → `DD.MM.YYYY` для подсказки столбца. */
function formatDay(day: string): string {
  const [y, m, d] = day.split("-");
  return y && m && d ? `${d}.${m}.${y}` : day;
}

/** Сводка «Расхода»: 3 итога за период, график по дням и (если `showLimits`) полосы недельных лимитов движков. */
export function UsageSummary({ data, showLimits = true }: { data: UsageOverview; showLimits?: boolean }) {
  const chartData: BarChartDatum[] = data.days.map((d) => ({
    key: d.day,
    label: shortDay(d.day),
    value: d.cost_usd,
    hint: t("{day}: {cost} · {tokens} токенов", {
      day: formatDay(d.day),
      cost: money(d.cost_usd),
      tokens: tokens(d.tokens),
    }),
  }));

  return (
    <section aria-label={t("Сводка расхода")} className="flex flex-col gap-4">
      {showLimits && data.limits.length > 0 ? (
        <div role="region" aria-label={t("Лимит недели")} className="flex flex-wrap items-center gap-3">
          {data.limits.map((l) => {
            const name = engineName(l.engine);
            if (l.used_pct === null) {
              return (
                <div
                  key={l.engine}
                  data-engine={l.engine}
                  title={t("лимит недели не известен")}
                  className="inline-flex items-center gap-1.5 rounded-lg border bg-card px-3 py-2 text-sm text-muted-foreground shadow-sm"
                >
                  <span className="font-medium text-foreground">{name}</span>
                  <span>—</span>
                </div>
              );
            }
            const used = Math.min(100, Math.max(0, l.used_pct));
            const isEstimate = l.source === "estimate";
            const usedText = `${isEstimate ? "≈" : ""}${pct(l.used_pct)}`;
            const barColor = used >= 100 ? "bg-destructive" : used >= 80 ? "bg-warning" : "bg-primary";
            const meta: string[] = [];
            if (l.resets_at) meta.push(t("сброс {time}", { time: resetLabel(l.resets_at) }));
            if (isEstimate) meta.push(t("оценка"));
            const details =
              l.left_pct !== null
                ? t("{name}: использовано {used}, осталось {left}", { name, used: usedText, left: pct(l.left_pct) })
                : t("{name}: использовано {used}", { name, used: usedText });
            return (
              <div
                key={l.engine}
                data-engine={l.engine}
                title={details}
                className="flex min-w-[12rem] flex-1 basis-[13rem] flex-col gap-1.5 rounded-lg border bg-card px-3.5 py-2.5 text-card-foreground shadow-sm"
              >
                <div className="flex items-baseline justify-between gap-2 text-sm">
                  <span className="truncate font-medium">{name}</span>
                  <span className="shrink-0 font-medium tabular-nums">{usedText}</span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(used)}
                    aria-label={t("{name}: использовано за неделю", { name })}
                    className={`h-full rounded-full ${barColor}`}
                    style={{ width: `${used}%` }}
                  />
                </div>
                {meta.length > 0 ? <div className="text-xs text-muted-foreground">{meta.join(" · ")}</div> : null}
              </div>
            );
          })}
        </div>
      ) : null}

      <dl className="m-0 grid grid-cols-1 gap-3 sm:grid-cols-3" data-slot="usage-totals">
        <Card
          className="flex flex-col gap-1 px-4 py-3"
          title={t("Цена при входе по подписке расчётная — по тарифам API, а не реальный счёт.")}
        >
          <dd className="m-0 text-xl font-semibold tabular-nums">{money(data.total.cost_usd)}</dd>
          <dt className="text-xs text-muted-foreground">{t("Расход")}</dt>
        </Card>
        <Card
          className="flex flex-col gap-1 px-4 py-3"
          title={data.total.output > 0 ? t("Выход: {n}", { n: tokens(data.total.output) }) : undefined}
        >
          <dd className="m-0 text-xl font-semibold tabular-nums">{tokens(data.total.tokens)}</dd>
          <dt className="text-xs text-muted-foreground">{t("Токены")}</dt>
        </Card>
        <Card className="flex flex-col gap-1 px-4 py-3">
          <dd className="m-0 flex items-baseline gap-2 text-xl font-semibold tabular-nums">
            <span>{data.total.runs}</span>
            {data.failed > 0 ? (
              <span className="text-xs font-normal text-destructive">{t("неудачных: {n}", { n: data.failed })}</span>
            ) : null}
          </dd>
          <dt className="text-xs text-muted-foreground">{t("Запуски")}</dt>
        </Card>
      </dl>

      <div className="flex flex-col gap-2 rounded-lg border bg-card px-4 py-3 text-card-foreground shadow-sm">
        <div className="text-xs font-medium text-muted-foreground">{t("По дням")}</div>
        <BarChart data={chartData} />
      </div>
    </section>
  );
}
