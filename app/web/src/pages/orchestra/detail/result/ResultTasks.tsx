import { useQuery } from "@tanstack/react-query";
import type { Task } from "@sheberhana/shared";

import { ComplexityBadge, EmptyState, ErrorState, LoadingState, TaskId } from "@/components/app";
import { Link } from "react-router";
import { getPlan, qk } from "../../../../api.ts";
import { taskUrl } from "../../../dashboard/labels.tsx";
import { minutes } from "../../../plans/labels.tsx";
import { splitTasks } from "./live.ts";

function TaskGroup({ pid, part, title, tasks }: { pid: number; part: string; title: string; tasks: Task[] }) {
  const headId = `orchestra-tasks-${part}`;
  return (
    <section data-part={part} aria-labelledby={headId} className="flex min-w-0 flex-col gap-1">
      <h3 id={headId} className="m-0 flex items-center gap-2 text-xs font-semibold">
        {title}
        <span data-part="count" className="tabular-nums text-muted-foreground">
          {tasks.length}
        </span>
      </h3>
      {tasks.length === 0 ? (
        <p className="m-0 text-xs text-muted-foreground">Задач нет.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {tasks.map((t) => (
            <li key={t.id} data-task={t.id} className="flex min-w-0 flex-col gap-0.5 text-sm">
              <Link to={taskUrl(pid, t.id)} className="min-w-0 underline-offset-4 hover:underline" title={t.title}>
                <TaskId id={t.id} className="block truncate" />
              </Link>
              <span className="[overflow-wrap:anywhere]">{t.title}</span>
              <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                {t.complexity ? <ComplexityBadge level={t.complexity} auto={t.complexity_auto} /> : null}
                {t.estimate_min !== undefined ? (
                  <span data-part="estimate" className="tabular-nums">
                    оценка {minutes(t.estimate_min)}
                  </span>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Задачи итога из плана: бэкенд · фронтенд, сборка (главная и сборочная) — отдельно. */
export function ResultTasks({ pid, planId, mainId }: { pid: number; planId: number; mainId: string | null }) {
  const q = useQuery({ queryKey: qk.plan(pid, planId), queryFn: () => getPlan(pid, planId) });
  if (q.isPending) return <LoadingState text="загружаю задачи…" />;
  if (q.isError) return <ErrorState error={q.error} title="Задачи не загрузились" onRetry={() => void q.refetch()} />;
  if (q.data.tasks.length === 0) return <EmptyState title="В плане нет задач" />;
  const split = splitTasks(q.data.tasks, mainId);
  return (
    <div data-part="tasks" className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <TaskGroup pid={pid} part="backend" title="Бэкенд" tasks={split.backend} />
        <TaskGroup pid={pid} part="frontend" title="Фронтенд" tasks={split.frontend} />
      </div>
      {split.assemble.length > 0 ? <TaskGroup pid={pid} part="assemble" title="Сборка" tasks={split.assemble} /> : null}
    </div>
  );
}
