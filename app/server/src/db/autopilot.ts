import type { DatabaseSync } from "node:sqlite";
import { AutopilotActionSchema, AutopilotJudgeSchema, AutopilotSettingsSchema, UpdateAutopilotSettingsSchema } from "@sheberhana/shared";
import type {
  AutopilotAction,
  AutopilotActionKind,
  AutopilotActionStatus,
  AutopilotJudge,
  AutopilotSettings,
  UpdateAutopilotSettings,
} from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";

// Настройка автопилота проекта и журнал его решений
// (таблицы project_autopilot, autopilot_actions; миграции 20261202-spr-57-server-autopilot_store,
// 20261215-spr-71-server-judge_store, 20261216-spr-72-server-hold_exits).

type Row = Record<string, unknown>;

const optStr = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const optNum = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

function parseJudge(raw: unknown): AutopilotJudge | null {
  if (raw === null || raw === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    return null;
  }
  const res = AutopilotJudgeSchema.safeParse(parsed);
  return res.success ? res.data : null;
}

/** Настройка проекта; нет строки — выключен с умолчаниями, но judge_questions: true. */
export function getAutopilot(db: DatabaseSync, projectId: number): AutopilotSettings {
  const row = db.prepare("SELECT * FROM project_autopilot WHERE project_id = ?").get(projectId) as Row | undefined;
  if (!row) return AutopilotSettingsSchema.parse({});
  return AutopilotSettingsSchema.parse({
    enabled: Number(row.enabled) === 1,
    plan_max: Number(row.plan_max),
    hourly_max: Number(row.hourly_max),
    disabled_reason: String(row.disabled_reason),
    judge_questions: Number(row.judge_questions) === 1,
  });
}

function writeAutopilot(db: DatabaseSync, projectId: number, s: AutopilotSettings, time: string): void {
  const judgeQuestions = s.judge_questions === false ? 0 : 1;
  db.prepare(
    `INSERT INTO project_autopilot (project_id, enabled, plan_max, hourly_max, disabled_reason, judge_questions, updated)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id) DO UPDATE SET enabled = excluded.enabled, plan_max = excluded.plan_max,
       hourly_max = excluded.hourly_max, disabled_reason = excluded.disabled_reason,
       judge_questions = excluded.judge_questions, updated = excluded.updated`,
  ).run(projectId, s.enabled ? 1 : 0, s.plan_max, s.hourly_max, s.disabled_reason, judgeQuestions, time);
}

/** Правка владельцем (upsert). Патч проверяется схемой; включение очищает disabled_reason. */
export function setAutopilot(db: DatabaseSync, projectId: number, patch: UpdateAutopilotSettings, time = nowSecond()): AutopilotSettings {
  const p = UpdateAutopilotSettingsSchema.parse(patch);
  const cur = getAutopilot(db, projectId);
  const next: AutopilotSettings = {
    enabled: p.enabled ?? cur.enabled,
    plan_max: p.plan_max ?? cur.plan_max,
    hourly_max: p.hourly_max ?? cur.hourly_max,
    disabled_reason: p.enabled === true ? "" : cur.disabled_reason,
    judge_questions: p.judge_questions ?? cur.judge_questions ?? true,
  };
  writeAutopilot(db, projectId, next, time);
  return getAutopilot(db, projectId);
}

/** Сервис выключает автопилот сам (лимит, сбои) и пишет причину. */
export function disableAutopilot(db: DatabaseSync, projectId: number, reason: string, time = nowSecond()): AutopilotSettings {
  writeAutopilot(db, projectId, { ...getAutopilot(db, projectId), enabled: false, disabled_reason: reason }, time);
  return getAutopilot(db, projectId);
}

/** Проекты с включённым автопилотом, по возрастанию id. */
export function enabledProjects(db: DatabaseSync): number[] {
  return (db.prepare("SELECT project_id FROM project_autopilot WHERE enabled = 1 ORDER BY project_id").all() as Row[]).map((r) =>
    Number(r.project_id),
  );
}

/**
 * Проекты прохода автопилота пауз: включён автопилот или «решать вопросы» (проект без строки настройки — включён),
 * кроме архивных; по возрастанию id.
 */
export function autopilotProjects(db: DatabaseSync): number[] {
  return (
    db
      .prepare(
        `SELECT p.id FROM projects p LEFT JOIN project_autopilot a ON a.project_id = p.id
         WHERE p.archived = 0 AND (a.project_id IS NULL OR a.enabled = 1 OR a.judge_questions = 1)
         ORDER BY p.id`,
      )
      .all() as Row[]
  ).map((r) => Number(r.id));
}

/** Запись журнала с данными отмены (undo в API не отдаётся — только признак undoable). */
export interface StoredAutopilotAction extends AutopilotAction {
  undo: unknown;
}

function toAction(row: Row): StoredAutopilotAction {
  const undo = row.undo === null || row.undo === undefined ? null : (JSON.parse(String(row.undo)) as unknown);
  const status = String(row.status) as AutopilotActionStatus;
  const undoneAt = optStr(row.undone_at);
  const judge = parseJudge(row.judge);
  const action = AutopilotActionSchema.parse({
    id: Number(row.id),
    project_id: Number(row.project_id),
    item_kind: String(row.item_kind),
    action: String(row.action),
    task_id: optStr(row.task_id),
    plan_id: optNum(row.plan_id),
    question_id: optNum(row.question_id),
    item_key: String(row.item_key),
    text: String(row.text),
    status,
    error: String(row.error),
    created: String(row.created),
    undone_at: undoneAt,
    undone_by: optStr(row.undone_by),
    undoable: undo !== null && undoneAt === null && status === "ok",
    judge,
  });
  return { ...action, undo };
}

export interface ClaimActionRow {
  project_id: number;
  item_kind: string;
  action: AutopilotActionKind;
  item_key: string;
  task_id?: string | null;
  plan_id?: number | null;
  question_id?: number | null;
  text?: string;
  created?: string;
}

/** Ошибка занятой, но ещё не завершённой записи: остаётся, если процесс упал между claimAction и finishAction. */
export const ACTION_UNFINISHED_ERROR = "не завершено: сервис прервался до итога";

/**
 * Занять пункт до исполнения: INSERT в журнал. Повтор item_key в проекте — null без исключения
 * (UNIQUE (project_id, item_key)): так пункт обрабатывается один раз даже при гонке циклов.
 * Статус пишется явно — failed с ACTION_UNFINISHED_ERROR, а не DEFAULT 'ok' миграции: начатое действие
 * не выглядит выполненным, пока finishAction не запишет итог.
 */
export function claimAction(db: DatabaseSync, row: ClaimActionRow): StoredAutopilotAction | null {
  const res = db
    .prepare(
      `INSERT INTO autopilot_actions (project_id, item_kind, action, task_id, plan_id, question_id, item_key, text, status, error, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?, ?)
       ON CONFLICT (project_id, item_key) DO NOTHING`,
    )
    .run(
      row.project_id,
      row.item_kind,
      row.action,
      row.task_id ?? null,
      row.plan_id ?? null,
      row.question_id ?? null,
      row.item_key,
      row.text ?? "",
      ACTION_UNFINISHED_ERROR,
      row.created ?? nowSecond(),
    );
  if (Number(res.changes) === 0) return null;
  return getAction(db, Number(res.lastInsertRowid))!;
}

/** Итог исполнения: статус, текст для журнала, данные отмены (undefined/null — отмена невозможна), ошибка, запись судьи. */
export function finishAction(
  db: DatabaseSync,
  id: number,
  status: AutopilotActionStatus,
  text: string,
  undo?: unknown,
  error = "",
  judge?: AutopilotJudge | null,
): StoredAutopilotAction | undefined {
  const undoJson = undo === undefined || undo === null ? null : JSON.stringify(undo);
  const judgeJson = judge === undefined || judge === null ? null : JSON.stringify(AutopilotJudgeSchema.parse(judge));
  db.prepare("UPDATE autopilot_actions SET status = ?, text = ?, undo = ?, error = ?, judge = ? WHERE id = ?").run(
    status,
    text,
    undoJson,
    error,
    judgeJson,
    id,
  );
  return getAction(db, id);
}

export function getAction(db: DatabaseSync, id: number): StoredAutopilotAction | undefined {
  const row = db.prepare("SELECT * FROM autopilot_actions WHERE id = ?").get(id) as Row | undefined;
  return row ? toAction(row) : undefined;
}

/** Действия проекта с момента since (YYYY-MM-DD HH:MM:SS) — для лимита в час. Отменённые тоже считаются. */
export function countActionsSince(db: DatabaseSync, projectId: number, since: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM autopilot_actions WHERE project_id = ? AND created >= ?").get(projectId, since) as Row;
  return Number(row.n);
}

/** Журнал, новые сверху; без projectId — по всем проектам. */
export function listActions(db: DatabaseSync, projectId?: number, limit = 100): StoredAutopilotAction[] {
  const rows = (
    projectId === undefined
      ? db.prepare("SELECT * FROM autopilot_actions ORDER BY created DESC, id DESC LIMIT ?").all(limit)
      : db.prepare("SELECT * FROM autopilot_actions WHERE project_id = ? ORDER BY created DESC, id DESC LIMIT ?").all(projectId, limit)
  ) as Row[];
  return rows.map(toAction);
}

/** Отметить отмену; повторная отмена ничего не меняет и возвращает false. */
export function markUndone(db: DatabaseSync, id: number, by: string, time = nowSecond()): boolean {
  const res = db.prepare("UPDATE autopilot_actions SET undone_at = ?, undone_by = ? WHERE id = ? AND undone_at IS NULL").run(time, by, id);
  return Number(res.changes) > 0;
}
