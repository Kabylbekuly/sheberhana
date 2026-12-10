import type { Task } from "@sheberhana/shared";

// Автосвязи плана: WEB/SERVER-подзадача ждёт все SHARED-подзадачи своего эпика. Модуль чистый.

type DepTask = Pick<Task, "id" | "area" | "parent_id" | "status" | "depends_on">;

const CONSUMER_AREAS = new Set(["WEB", "SERVER"]);

function area(t: DepTask): string {
  return t.area.trim().toUpperCase();
}

/**
 * Для каждого черновика области WEB/SERVER с непустым parent_id — полный список depends_on:
 * явные связи (порядок сохранён) плюс SHARED-задачи плана с тем же parent_id, которых там ещё нет.
 * В результат попадают только черновики, у которых список изменился. Опубликованные задачи не переписываются,
 * но как SHARED учитываются; закрытые без выполнения (old) — нет. Идемпотентно.
 */
export function contractDeps(tasks: DepTask[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const t of tasks) {
    if (t.status !== "draft" || !CONSUMER_AREAS.has(area(t))) continue;
    const parent = t.parent_id?.trim();
    if (!parent) continue;
    const have = new Set(t.depends_on);
    const add = tasks
      .filter((s) => s.id !== t.id && area(s) === "SHARED" && s.status !== "old" && s.parent_id?.trim() === parent && !have.has(s.id))
      .map((s) => s.id)
      .sort();
    if (add.length > 0) out.set(t.id, [...t.depends_on, ...add]);
  }
  return out;
}

/** Задачи плана с применёнными автосвязями (без записи). */
export function withContractDeps<T extends DepTask>(tasks: T[]): T[] {
  const deps = contractDeps(tasks);
  if (deps.size === 0) return tasks;
  return tasks.map((t) => (deps.has(t.id) ? { ...t, depends_on: deps.get(t.id)! } : t));
}
