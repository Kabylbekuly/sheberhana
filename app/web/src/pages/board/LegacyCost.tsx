import { useQuery } from "@tanstack/react-query";
import type { Task, TaskDetail, UsageRow } from "@sheberhana/shared";
import { getTask, getUsage } from "../../api.ts";
import { money } from "../../format.ts";
import { t } from "@/i18n";

// Стоимость задачи хранится с точностью до цента и включает последующие запуски.
export function legacyBalance(task: Task, rows: UsageRow[]): number {
  const runs = rows.filter((r) => r.key === task.id).reduce((sum, r) => sum + r.cost_usd, 0);
  return Math.max(0, Math.round((task.cost - runs) * 100) / 100);
}

export function legacyCost(tasks: TaskDetail[], rows: UsageRow[]): number {
  return tasks.reduce((sum, task) => (
    task.events.some((e) => e.kind === "import") ? sum + legacyBalance(task, rows) : sum
  ), 0);
}

export function LegacyCost({ pid, tasks }: { pid: number; tasks: Task[] }) {
  const cost = useQuery({
    queryKey: ["legacy-cost", pid, tasks.map((task) => [task.id, task.cost, task.updated])],
    queryFn: async () => {
      if (!tasks.some((task) => task.cost > 0)) return 0;
      const usage = await getUsage("task", pid);
      const candidates = tasks.filter((task) => legacyBalance(task, usage.rows) > 0);
      // Не загружаем журнал каждой задачи доски — только ненулевой остаток.
      const details: TaskDetail[] = [];
      for (const task of candidates) details.push(await getTask(pid, task.id));
      return legacyCost(details, usage.rows);
    },
  });

  // в шапке доски — сноска «*» с подсказкой: полная фраза доступна наведением и чтению с экрана
  if (cost.isError) {
    return (
      <button type="button" className="ml-1 cursor-pointer border-0 bg-transparent p-0 text-xs text-warning underline" onClick={() => void cost.refetch()}>
        {t("Не удалось посчитать старую доску — повторить")}
      </button>
    );
  }
  const text = cost.isPending ? t("считаю расход старой доски…") : t("из них {sum} — задачи старой доски до 25.11", { sum: money(cost.data) });
  return (
    <span title={text} className="cursor-help font-normal text-muted-foreground">
      <span aria-hidden="true">*</span>
      <span className="sr-only">{text}</span>
    </span>
  );
}
