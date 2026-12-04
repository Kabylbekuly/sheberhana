import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { SWARM_ASSEMBLE_SUFFIX, type SwarmStats, type Task } from "@sheberhana/shared";
import { ErrorState, LoadingState, StatusBadge } from "@/components/app";
import { locale, t } from "@/i18n";
import { getTask, listRuns, qk } from "../../../api.ts";
import { parseTime } from "../../../format.ts";

const number = (n: number) => n.toLocaleString(locale(), { maximumFractionDigits: 1 });

export function Swarm({ pid, id, stats, items }: { pid: number; id: string; stats: SwarmStats; items: Task[] }) {
  const detail = useQuery({
    queryKey: qk.task(pid, id), queryFn: () => getTask(pid, id),
    refetchInterval: (q) => q.state.data?.swarm?.finished ? false : 3000,
  });
  const current = detail.data?.swarm ?? stats;
  const queries = useQueries({ queries: items.map((item) => ({
    queryKey: qk.runs(pid, item.id), queryFn: () => listRuns(pid, item.id),
    refetchInterval: current.finished ? false as const : 3000,
  })) });
  const lanes = new Map<string, { task: Task; seconds: number | null }[]>();
  items.forEach((task, i) => {
    const runs = queries[i]?.data?.map((x) => x.run) ?? [];
    const latest = [...runs].sort((a, b) => b.id - a.id).find((r) => r.role === "worker");
    const owner = task.owner || latest?.agent || t("Ждут исполнителя");
    const seconds = queries[i]?.data ? runs.reduce((sum, run) => sum + (run.finished ? run.seconds : Math.max(0, (Date.now() - parseTime(run.started).getTime()) / 1000)), 0) : null;
    const lane = lanes.get(owner) ?? [];
    lane.push({ task, seconds });
    lanes.set(owner, lane);
  });
  const parts = items.filter((item) => !item.id.endsWith(SWARM_ASSEMBLE_SUFFIX));
  const contracts = parts.filter((item) => !item.depends_on.some((dep) => parts.some((p) => p.id === dep)) && parts.some((p) => p.depends_on.includes(item.id)));
  return (
    <section aria-label={t("Ход роя")} className="flex flex-col gap-3 rounded-md border border-border p-3 text-sm">
      <h3 className="m-0 font-semibold">
        {current.finished
          ? t("Рой · до {n} исполнителей · завершён", { n: current.parallel })
          : t("Рой · до {n} исполнителей · идёт", { n: current.parallel })}
      </h3>
      <p className="m-0">
        {t("Влито {merged} из {total} · осталось {left}", {
          merged: current.subtasks_merged,
          total: current.subtasks_total,
          left: Math.max(0, current.subtasks_total - current.subtasks_merged),
        })}
      </p>
      <p className="m-0 tabular-nums">
        {t("По часам {wall} мин · работы исполнителей {agent} мин · ускорение {speedup}", {
          wall: number(current.wall_seconds / 60),
          agent: number(current.agent_seconds / 60),
          speedup: current.wall_seconds > 0 ? `×${number(current.agent_seconds / current.wall_seconds)}` : "—",
        })}
      </p>
      {detail.error ? <ErrorState error={detail.error} title={t("Не удалось обновить итог роя")} onRetry={() => void detail.refetch()} /> : null}
      {queries.some((q) => q.isPending) ? <LoadingState rows={1} /> : null}
      {queries.some((q) => q.isError) ? <ErrorState error={queries.find((q) => q.isError)?.error} title={t("Не удалось загрузить время подзадач")} onRetry={() => { queries.forEach((q) => { if (q.isError) void q.refetch(); }); }} /> : null}
      {items.length === 0 ? <p className="m-0 text-muted-foreground">{t("Подзадач роя пока нет")}</p> : null}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {[...lanes].map(([owner, tasks]) => (
          <section key={owner} aria-label={t("Дорожка: {owner}", { owner })} className="min-w-0 rounded-md bg-muted/40 p-3">
            <h4 className="m-0 mb-2 font-medium">{owner}</h4>
            <ul className="m-0 flex list-none flex-col gap-3 p-0">
              {tasks.map(({ task, seconds }) => (
                <li key={task.id} className="flex flex-col gap-1">
                  <Link to={`/p/${pid}/tasks/${encodeURIComponent(task.id)}`} className="break-words">{task.title}</Link>
                  {task.id.endsWith(SWARM_ASSEMBLE_SUFFIX) ? <span className="font-medium">{t("Сборка")}</span> : contracts.some((c) => c.id === task.id) ? <span className="font-medium">{t("Контракт")}</span> : null}
                  <div className="flex flex-wrap items-center gap-2"><StatusBadge status={task.status} /><span>{seconds === null ? t("Время —") : t("{n} мин", { n: number(seconds / 60) })}</span></div>
                  {task.merged ? <span className="text-success">{t("Влита")}</span> : task.status === "done" ? <span>{t("Ждёт слияния")}</span> : null}
                  {task.hold_reason ? <span className="text-muted-foreground">{task.hold_reason}</span> : null}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </section>
  );
}
