import { useQuery } from "@tanstack/react-query";
import { getAgentRating, qk } from "../../api.ts";
import { duration, money } from "../../format.ts";
import { ErrorState, LoadingState, TaskRef } from "@/components/app";
import { Card, CardContent } from "@/components/ui/card";
import { t } from "@/i18n";
import { StarsValue } from "../ratings/Stars.tsx";

function Tile({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Card className="gap-1 py-3">
      <CardContent className="flex flex-col gap-0.5 px-3">
        <span className="text-xs text-muted-foreground">{label}</span>
        <span className="text-base font-semibold tabular-nums">{children}</span>
      </CardContent>
    </Card>
  );
}

/** Блок «Оценка» на странице агента: главные цифры за 30 дней, звёзды, последние задачи со звёздами. */
export function AgentRatingBlock({ id }: { id: number }) {
  const q = useQuery({ queryKey: qk.agentRating(id), queryFn: () => getAgentRating(id, { days: 30 }) });
  return (
    <section aria-label={t("Оценка", "stars")} className="flex flex-col gap-3">
      <h3 className="m-0 text-sm font-semibold">{t("Оценка", "stars")}</h3>
      {q.isPending ? <LoadingState rows={2} /> : null}
      {q.isError ? (
        <ErrorState error={q.error} title={t("Не удалось загрузить оценку")} onRetry={() => void q.refetch()} />
      ) : null}
      {q.data ? (
        <>
          <p className="m-0 text-xs text-muted-foreground">{t("За 30 дней.")}</p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Tile label={t("Влито")}>{q.data.row.tasks}</Tile>
            <Tile label={t("С первого раза")}>
              {q.data.row.tasks > 0 ? `${Math.round((q.data.row.first_time / q.data.row.tasks) * 100)}%` : "—"}
            </Tile>
            <Tile label={t("Среднее время")}>{q.data.row.tasks > 0 ? duration(q.data.row.avg_seconds) : "—"}</Tile>
            <Tile label={t("Средняя цена")}>{q.data.row.tasks > 0 ? money(q.data.row.avg_cost_usd) : "—"}</Tile>
          </div>
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-ui">
            <span className="flex items-center gap-2">
              {t("Владелец:")} <StarsValue value={q.data.row.owner_stars} count={q.data.row.owner_count} label={t("Звёзды владельца")} />
            </span>
            <span className="flex items-center gap-2">
              {t("Проверяющий:")}{" "}
              <StarsValue value={q.data.row.reviewer_stars} count={q.data.row.reviewer_count} label={t("Звёзды проверяющего")} />
            </span>
          </div>
          {q.data.tasks.length === 0 ? (
            <p className="m-0 text-ui text-muted-foreground">{t("Влитых задач у агента пока нет.")}</p>
          ) : (
            <ul aria-label={t("Последние задачи")} className="m-0 flex list-none flex-col divide-y divide-border rounded-md border p-0">
              {q.data.tasks.map((task) => (
                <li key={`${task.project_id}/${task.task_id}`} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2">
                  <TaskRef
                    id={task.task_id}
                    title={task.title}
                    to={`/p/${task.project_id}/tasks/${encodeURIComponent(task.task_id)}`}
                    className="text-ui"
                  />
                  <div className="flex items-center gap-3">
                    <StarsValue value={task.owner_stars} label={t("Звёзды владельца")} />
                    {task.reviewer_stars !== null ? <StarsValue value={task.reviewer_stars} label={t("Звёзды проверяющего")} /> : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}
    </section>
  );
}
