import type { DatabaseSync } from "node:sqlite";
import type { AttentionItem } from "@sheberhana/shared";

// Пункты «Ждёт меня» вида git_guard: смена path проекта ждёт accept сторожа git (git/guard.ts, поле pending записи
// git_guard:<pid>). Один пакетный запрос к settings, без git и N+1; значений конфигурации в пункте нет.

/** Один пункт на проект с ожиданием; архивные проекты пропущены. */
export function gitGuardItems(db: DatabaseSync, project?: number): AttentionItem[] {
  const rows = db
    .prepare(
      `SELECT p.id AS project_id, p.name AS project_name, s.value AS value, s.updated_at AS updated
       FROM settings s
       JOIN projects p ON s.key = 'git_guard:' || p.id AND p.archived = 0
       WHERE (CASE WHEN json_valid(s.value) THEN json_type(s.value, '$.pending') END) = 'object'
         AND (? IS NULL OR p.id = ?)
       ORDER BY p.id`,
    )
    .all(project ?? null, project ?? null);
  return rows.map((row) => {
    let at = "";
    try {
      const v = JSON.parse(String(row.value)) as { pending?: { at?: unknown } };
      if (typeof v.pending?.at === "string") at = v.pending.at;
    } catch {
      /* отфильтровано json_valid */
    }
    return {
      kind: "git_guard",
      project_id: Number(row.project_id),
      project_name: String(row.project_name),
      task_id: null,
      title: null,
      text: "путь проекта сменился — настройку git новой папки нужно подтвердить («Репозиторий» → «Сторож git»)",
      time: /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(at) ? at : String(row.updated),
      who: null,
    } satisfies AttentionItem;
  });
}
