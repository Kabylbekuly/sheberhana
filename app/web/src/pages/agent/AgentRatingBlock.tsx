import { useQuery } from "@tanstack/react-query";
import { getAgentRating, qk } from "../../api.ts";
import { duration, money } from "../../format.ts";
import { ErrorState, LoadingState, TaskRef } from "@/components/app";
import { Card, CardContent } from "@/components/ui/card";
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
    <section aria-label="Оценка" className="flex flex-col gap-3">
      <h3 className="m-0 text-sm font-semibold">Оценка</h3>
      {q.isPending ? <LoadingState rows={2} /> : null}
      {q.isError ? (
        <ErrorState error={q.error} title="Не удалось загрузить оценку" onRetry={() => void q.refetch()} />
      ) : null}
      {q.data ? (
        <>
          <p className="m-0 text-xs text-muted-foreground">За 30 дней.</p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Tile label="Влито">{q.data.row.tasks}</Tile>
            <Tile label="С первого раза">
              {q.data.row.tasks > 0 ? `${Math.round((q.data.row.first_time / q.data.row.tasks) * 100)}%` : "—"}
            </Tile>
            <Tile label="Среднее время">{q.data.row.tasks > 0 ? duration(q.data.row.avg_seconds) : "—"}</Tile>
            <Tile label="Средняя цена">{q.data.row.tasks > 0 ? money(q.data.row.avg_cost_usd) : "—"}</Tile>
          </div>
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-ui">
            <span className="flex items-center gap-2">
              Владелец: <StarsValue value={q.data.row.owner_stars} count={q.data.row.owner_count} label="Звёзды владельца" />
            </span>
            <span className="flex items-center gap-2">
              Проверяющий:{" "}
              <StarsValue value={q.data.row.reviewer_stars} count={q.data.row.reviewer_count} label="Звёзды проверяющего" />
            </span>
          </div>
          {q.data.tasks.length === 0 ? (
            <p className="m-0 text-ui text-muted-foreground">Влитых задач у агента пока нет.</p>
          ) : (
            <ul aria-label="Последние задачи" className="m-0 flex list-none flex-col divide-y divide-border rounded-md border p-0">
              {q.data.tasks.map((t) => (
                <li key={`${t.project_id}/${t.task_id}`} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2">
                  <TaskRef
                    id={t.task_id}
                    title={t.title}
                    to={`/p/${t.project_id}/tasks/${encodeURIComponent(t.task_id)}`}
                    className="text-ui"
                  />
                  <div className="flex items-center gap-3">
                    <StarsValue value={t.owner_stars} label="Звёзды владельца" />
                    {t.reviewer_stars !== null ? <StarsValue value={t.reviewer_stars} label="Звёзды проверяющего" /> : null}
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
