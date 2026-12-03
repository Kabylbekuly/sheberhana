import type { DatabaseSync } from "node:sqlite";
import type { AttentionItem, Runner } from "@sheberhana/shared";
import { getRunSilentMinutes } from "../db/settings.ts";
import { parseSecond } from "../quota/compute.ts";
import { getRunStep } from "../runner/session.ts";

// Живые запуски задач без вывода дольше порога (run_silent_minutes, по умолчанию 15 мин):
// один запрос по незавершённым запускам с задачей в неархивных проектах; время последнего вывода —
// из памяти процесса (getRunStep), пока шагов не было — runs.started.
//
// Доступ: пункты идут по всем проектам без фильтра членства — как и весь listAttention, они только для владельца
// sheberhana. /api/dashboard* нет в USER_ROUTES (auth/permissions.ts), человеку со входом там 403, а /api/me/waiting
// добавляет listAttention только владельцу (api/my-waiting.ts). Тест — api-watch.test.ts.

type Row = Record<string, unknown>;
type SqlValue = string | number | null;

const RUNNING_SQL = `
SELECT r.id, r.project_id, p.name AS project_name, r.task_id, t.title AS task_title,
  r.agent, r.engine, r.model, r.started
FROM runs r
JOIN projects p ON p.id = r.project_id AND p.archived = 0
LEFT JOIN tasks t ON t.project_id = r.project_id AND t.id = r.task_id
WHERE r.finished IS NULL AND r.task_id IS NOT NULL AND r.task_id <> ''
  AND (?1 IS NULL OR r.project_id = ?1)
ORDER BY r.id`;

function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

function sec(time: string): string {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(time) ? `${time}:00` : time;
}

function silentText(minutes: number, engine: string | null, model: string | null, lastStep: string): string {
  const parts = [`нет вывода ${minutes} мин`];
  const engineModel = engine && model ? `${engine} / ${model}` : engine || model || "";
  if (engineModel !== "") parts.push(engineModel);
  if (lastStep !== "") parts.push(`последний шаг: ${lastStep}`);
  return parts.join(" · ");
}

// Запуски с нечитаемым временем последнего вывода, о которых уже написано в лог: список опрашивается часто,
// поэтому одна строка на запуск. Закончившиеся запуски из множества уходят при следующем вызове.
const warnedBadTime = new Set<number>();

/** Пункты «Ждёт меня» для живых запусков без вывода не меньше порога `run_silent_minutes`. */
export function silentRunItems(
  db: DatabaseSync,
  opts: { runners: Runner[]; project?: number; now?: Date },
): AttentionItem[] {
  const live = new Set(opts.runners.filter((r) => r.alive).map((r) => `${r.project_id}\u0000${r.name}`));
  if (live.size === 0) return [];

  const now = opts.now ?? new Date();
  const threshold = getRunSilentMinutes(db);
  const project: SqlValue = opts.project ?? null;
  const items: AttentionItem[] = [];
  const rows = db.prepare(RUNNING_SQL).all(project) as Row[];
  if (project === null) {
    const running = new Set(rows.map((r) => Number(r.id)));
    for (const id of warnedBadTime) if (!running.has(id)) warnedBadTime.delete(id);
  }

  for (const row of rows) {
    const projectId = Number(row.project_id);
    const agent = str(row.agent);
    if (!live.has(`${projectId}\u0000${agent}`)) continue;

    const runId = Number(row.id);
    const step = getRunStep(db, runId);
    const lastOutput = sec(step?.at ?? str(row.started));
    let lastAt: Date;
    try {
      lastAt = parseSecond(lastOutput);
    } catch (e) {
      if (!warnedBadTime.has(runId)) {
        warnedBadTime.add(runId);
        console.error(
          `запуск №${runId} (${str(row.task_id)}): время последнего вывода «${lastOutput}» не читается, ` +
            `проверка «нет вывода» пропущена — ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      continue;
    }

    const silentMinutes = Math.floor((now.getTime() - lastAt.getTime()) / 60_000);
    if (silentMinutes < threshold) continue;

    const engine = row.engine == null || str(row.engine) === "" ? null : str(row.engine);
    const model = row.model == null || str(row.model) === "" ? null : str(row.model);
    const lastStep = step?.text ?? "";

    items.push({
      kind: "run_silent",
      project_id: projectId,
      project_name: str(row.project_name),
      task_id: str(row.task_id),
      title: row.task_title == null ? null : str(row.task_title),
      text: silentText(silentMinutes, engine, model, lastStep),
      time: lastOutput,
      who: agent || null,
      engine,
      model,
      run_id: runId,
      last_output: lastOutput,
      silent_minutes: silentMinutes,
      last_step: lastStep,
    });
  }

  return items;
}
