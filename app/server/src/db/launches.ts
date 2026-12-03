import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_LAUNCH_CONCURRENCY, LaunchOriginSchema, LaunchSettingsSchema, LaunchStatusSchema } from "@sheberhana/shared";
import type { LaunchOrigin, LaunchSettings, LaunchStatus, LaunchTaskRef } from "@sheberhana/shared";
import { withTx } from "./tx.ts";
import { getSetting, setSetting } from "./settings.ts";

type Row = Record<string, unknown>;

/** Строка таблицы `launches`; ход дня и задачи с названиями собирает планировщик запуска. */
export type LaunchRow = {
  id: number;
  status: LaunchStatus;
  concurrency: number;
  started: string;
  finished: string | null;
  reason: string;
};

export type LaunchTaskRow = {
  launch_id: number;
  project_id: number;
  task_id: string;
  origin: LaunchOrigin;
  added: string;
};

export type NewLaunch = {
  concurrency: number;
  started: string;
  tasks: LaunchTaskRef[];
};

export const LAUNCH_SETTINGS_KEY = "launch";

function toLaunch(row: Row): LaunchRow {
  return {
    id: Number(row.id),
    status: LaunchStatusSchema.parse(row.status),
    concurrency: Number(row.concurrency),
    started: String(row.started),
    finished: row.finished == null ? null : String(row.finished),
    reason: String(row.reason),
  };
}

function toLaunchTask(row: Row): LaunchTaskRow {
  return {
    launch_id: Number(row.launch_id),
    project_id: Number(row.project_id),
    task_id: String(row.task_id),
    origin: LaunchOriginSchema.parse(row.origin),
    added: String(row.added),
  };
}

export function getLaunch(db: DatabaseSync, id: number): LaunchRow | undefined {
  const row = db.prepare("SELECT * FROM launches WHERE id = ?").get(id);
  return row ? toLaunch(row) : undefined;
}

/** Идущий запуск дня (не больше одного). */
export function currentLaunch(db: DatabaseSync): LaunchRow | undefined {
  const row = db.prepare("SELECT * FROM launches WHERE status = 'running'").get();
  return row ? toLaunch(row) : undefined;
}

/** Последний запуск по id — идущий или законченный. */
export function lastLaunch(db: DatabaseSync): LaunchRow | undefined {
  const row = db.prepare("SELECT * FROM launches ORDER BY id DESC LIMIT 1").get();
  return row ? toLaunch(row) : undefined;
}

/** Новый запуск в `running` с отмеченными задачами одной транзакцией; второй running — ошибка уникальности. */
export function insertLaunch(db: DatabaseSync, launch: NewLaunch): LaunchRow {
  return withTx(db, () => {
    const res = db
      .prepare("INSERT INTO launches (status, concurrency, started) VALUES ('running', ?, ?)")
      .run(launch.concurrency, launch.started);
    const id = Number(res.lastInsertRowid);
    const ins = db.prepare(
      "INSERT INTO launch_tasks (launch_id, project_id, task_id, origin, added) VALUES (?, ?, ?, 'picked', ?)",
    );
    for (const t of launch.tasks) ins.run(id, t.project_id, t.task_id, launch.started);
    return getLaunch(db, id)!;
  });
}

/** Добавляет задачу в запуск; если она уже там — ничего не меняет. true — если добавлена. */
export function addLaunchTask(
  db: DatabaseSync,
  launchId: number,
  ref: LaunchTaskRef,
  origin: LaunchOrigin,
  added: string,
): boolean {
  const res = db
    .prepare(
      `INSERT INTO launch_tasks (launch_id, project_id, task_id, origin, added) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (launch_id, project_id, task_id) DO NOTHING`,
    )
    .run(launchId, ref.project_id, ref.task_id, origin, added);
  return Number(res.changes) > 0;
}

export function listLaunchTasks(db: DatabaseSync, launchId: number): LaunchTaskRow[] {
  return db
    .prepare("SELECT * FROM launch_tasks WHERE launch_id = ? ORDER BY added, rowid")
    .all(launchId)
    .map(toLaunchTask);
}

/** Заканчивает идущий запуск; не running или нет такого — undefined. */
export function finishLaunch(
  db: DatabaseSync,
  id: number,
  status: Exclude<LaunchStatus, "running">,
  finished: string,
  reason: string,
): LaunchRow | undefined {
  const res = db
    .prepare("UPDATE launches SET status = ?, finished = ?, reason = ? WHERE id = ? AND status = 'running'")
    .run(status, finished, reason, id);
  if (Number(res.changes) === 0) return undefined;
  return getLaunch(db, id);
}

/** Настройка запуска дня; нет записи или она битая — умолчание. */
export function getLaunchSettings(db: DatabaseSync): LaunchSettings {
  const raw = getSetting(db, LAUNCH_SETTINGS_KEY);
  if (raw !== undefined) {
    try {
      const parsed = LaunchSettingsSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // битый JSON — умолчание
    }
  }
  return { concurrency: DEFAULT_LAUNCH_CONCURRENCY };
}

/** Записывает настройку; неверное значение — ошибка zod. */
export function setLaunchSettings(db: DatabaseSync, s: LaunchSettings): LaunchSettings {
  const value = LaunchSettingsSchema.parse(s);
  setSetting(db, LAUNCH_SETTINGS_KEY, JSON.stringify(value));
  return value;
}
