import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { BotIcon, ClockIcon, GitMergeIcon } from "lucide-react";
import { qk, setPlanThreshold } from "../../api.ts";
import { ago, duration } from "../../format.ts";
import { ErrorState, InlineError, LoadingState } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { t } from "@/i18n";
import { PlanRefreshButton, PlanUsageList, usePlanUsage } from "../../components/plan-usage/PlanUsage.tsx";

/** Порог лимита подписки для выбора агента: агенту выше порога новая задача не отдаётся. */
function ThresholdField({ value }: { value: number }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState(String(value));
  const save = useMutation({
    mutationFn: (n: number) => setPlanThreshold(n),
    onSuccess: (data) => client.setQueryData(qk.planUsage(), data),
  });
  const n = Number(draft);
  const valid = Number.isInteger(n) && n >= 1 && n <= 100;
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) save.mutate(n);
      }}
    >
      <label className="flex flex-col gap-1 text-sm">
        <span>{t("Не давать новые задачи агенту, если подписка использована на, %")}</span>
        <Input
          type="number"
          min={1}
          max={100}
          inputMode="numeric"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          aria-invalid={!valid || undefined}
          className="w-24"
        />
      </label>
      <Button type="submit" variant="outline" size="sm" disabled={!valid || n === value || save.isPending}>
        {t("Сохранить порог")}
      </Button>
      {save.error ? <InlineError error={save.error} title={t("Не удалось сохранить порог")} /> : null}
    </form>
  );
}

/** Верх страницы «Расход»: плитки за неделю и лимиты подписок провайдеров (как «Статистика и использование» в Orca). */
export function PlanUsageSection() {
  const q = usePlanUsage();
  const data = q.data;
  const tiles = data
    ? [
        { icon: BotIcon, value: String(data.stats.runs), label: t("Запущено агентов") },
        { icon: ClockIcon, value: duration(data.stats.seconds), label: t("Время работы агентов") },
        { icon: GitMergeIcon, value: String(data.stats.merged), label: t("Влито задач") },
      ]
    : [];
  return (
    <section aria-labelledby="plan-usage-title" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 id="plan-usage-title" className="m-0 text-base font-semibold">
            {t("Лимиты подписок")}
          </h2>
          {data?.fetched_at ? <span className="text-xs text-muted-foreground">{t("обновлено {when}", { when: ago(data.fetched_at) })}</span> : null}
        </div>
        <PlanRefreshButton />
      </div>
      {q.isPending ? <LoadingState /> : null}
      {q.error ? <ErrorState error={q.error} title={t("Не удалось загрузить лимиты")} onRetry={() => void q.refetch()} /> : null}
      {data ? (
        <>
          <div className="flex flex-col gap-1">
            <dl className="m-0 grid grid-cols-1 gap-3 sm:grid-cols-3">
              {tiles.map((tile) => (
                <div key={tile.label} className="flex items-center gap-3 rounded-lg border p-3">
                  <tile.icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                  <div className="flex min-w-0 flex-col-reverse">
                    <dt className="text-xs text-muted-foreground">{tile.label}</dt>
                    <dd className="m-0 text-lg font-semibold tabular-nums">{tile.value}</dd>
                  </div>
                </div>
              ))}
            </dl>
            <span className="text-xs text-muted-foreground">{t("за {n} дн", { n: data.stats.days })}</span>
          </div>
          <div className="max-w-xl rounded-lg border p-3">
            <PlanUsageList data={data} />
          </div>
          <ThresholdField key={data.threshold_pct} value={data.threshold_pct} />
        </>
      ) : null}
    </section>
  );
}
