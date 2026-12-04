import { useQuery } from "@tanstack/react-query";
import { COMPLEXITY_LABEL, EstimatesReportSchema } from "@sheberhana/shared";
import type { EstimatesReport } from "@sheberhana/shared";
import { AreaBadge, ErrorState, TaskRef } from "@/components/app";
import { qk, request } from "../../api.ts";
import { taskUrl } from "../dashboard/labels.tsx";
import { EstimateFact } from "../plans/labels.tsx";
import { Block, Loading } from "./Block.tsx";
import { language, t } from "@/i18n";

/** Сколько готовых задач с оценкой нужно, чтобы говорить о точности (как в подсказке для lead). */
const ESTIMATES_MIN = 5;
const estimatesKey = (pid: number) => [...qk.project(pid), "estimates"] as const;
const getEstimates = (pid: number): Promise<EstimatesReport> =>
  request(EstimatesReportSchema, "GET", `/api/projects/${pid}/estimates`);

/** `1.45` → «1,5» (по-английски «1.5»); целые — без дробной части. */
const num = (x: number) => {
  const s = String(Math.round(x * 10) / 10);
  return language() === "en" ? s : s.replace(".", ",");
};
const times = (ratio: number) => `×${num(ratio)}`;
export const percent = (share: number) => `${Math.round(share * 100)}%`;

/** Что значит медиана факт/оценка — словами. */
function ratioMeaning(ratio: number): string {
  if (ratio > 1.1) return t("lead занижает: работа идёт в {n} раза дольше оценки", { n: num(ratio) });
  if (ratio < 0.9) return t("lead завышает: работа идёт быстрее оценки ({ratio})", { ratio: times(ratio) });
  return t("оценки близки к факту");
}

/** Точность оценок lead: насколько факт расходится с оценкой и где сильнее всего. */
export function Estimates({ pid }: { pid: number }) {
  const q = useQuery({ queryKey: estimatesKey(pid), queryFn: () => getEstimates(pid) });
  const r = q.data;
  const o = r?.overall;
  const TH = "px-2 py-1 text-left font-medium text-muted-foreground";
  const TD = "px-2 py-1";
  return (
    <Block id="estimates" title={t("Точность оценок lead")}>
      {q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !r ? (
        <Loading />
      ) : !o || r.count < ESTIMATES_MIN ? (
        <p className="m-0 text-sm text-muted-foreground">
          {t("Оценок пока мало (нужно {n} готовых задач с оценкой)", { n: ESTIMATES_MIN })}
          {r.count > 0 ? <span className="tabular-nums">{t(" — сейчас {n}", { n: r.count })}</span> : null}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-2 text-sm" data-slot="estimates-summary">
            <div className="rounded-md border border-border px-2.5 py-1" data-slot="estimates-median">
              <span className="text-muted-foreground">{t("Факт к оценке, медиана: ")}</span>
              <b className="tabular-nums">{times(o.median_ratio)}</b>
            </div>
            <div className="rounded-md border border-border px-2.5 py-1" data-slot="estimates-within">
              <span className="text-muted-foreground">{t("В пределах ±30%: ")}</span>
              <b className="tabular-nums">{percent(o.within_30)}</b>
            </div>
          </div>
          <p className="m-0 text-xs text-muted-foreground">
            {t("{meaning}. Учтены последние готовые задачи с оценкой: {n}.", { meaning: ratioMeaning(o.median_ratio), n: r.count })}
          </p>
          {r.by_area_complexity.length > 0 ? (
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full border-collapse text-sm tabular-nums">
                <caption className="sr-only">{t("Точность оценок по областям и сложности")}</caption>
                <thead>
                  <tr className="border-b border-border text-xs">
                    <th scope="col" className={TH}>{t("Область")}</th>
                    <th scope="col" className={TH}>{t("Сложность")}</th>
                    <th scope="col" className={TH}>{t("Задач")}</th>
                    <th scope="col" className={TH}>{t("Оценка")}</th>
                    <th scope="col" className={TH}>{t("Факт")}</th>
                    <th scope="col" className={TH}>{t("Факт к оценке")}</th>
                    <th scope="col" className={TH}>{t("В ±30%")}</th>
                  </tr>
                </thead>
                <tbody>
                  {r.by_area_complexity.map((row) => (
                    <tr key={`${row.area}/${row.complexity}`} className="border-b border-border last:border-0" data-row={`${row.area}/${row.complexity}`}>
                      <td className={TD}>
                        <AreaBadge area={row.area} />
                      </td>
                      <td className={TD}>{t(COMPLEXITY_LABEL[row.complexity])}</td>
                      <td className={TD}>{row.count}</td>
                      <td className={TD}>{t("{n} мин", { n: num(row.median_estimate_min) })}</td>
                      <td className={TD}>{t("{n} мин", { n: num(row.median_actual_min) })}</td>
                      <td className={TD}>{times(row.median_ratio)}</td>
                      <td className={TD}>{percent(row.within_30)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {r.worst.length > 0 ? (
            <div className="flex flex-col gap-1">
              <h4 className="m-0 text-xs font-medium text-muted-foreground">{t("Худшие промахи")}</h4>
              <ul className="m-0 flex list-none flex-col divide-y divide-border rounded-md border border-border p-0" data-slot="estimates-worst">
                {r.worst.slice(0, 5).map((m) => (
                  <li key={m.task_id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-1.5 text-sm">
                    <TaskRef id={m.task_id} to={taskUrl(pid, m.task_id)} />
                    <span className="text-xs text-muted-foreground">
                      <EstimateFact estimate={m.estimate_min} actual={m.actual_min} /> · <span className="tabular-nums">{times(m.ratio)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      )}
    </Block>
  );
}
