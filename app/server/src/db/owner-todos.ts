import type { DatabaseSync } from "node:sqlite";
import { OwnerTodoSchema } from "@sheberhana/shared";
import type { OwnerTodo } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";

// «Дела владельца» (owner_todos, миграция 20261216-spr-72-server-hold_exits): дела, которые автопилот пауз
// оставляет владельцу, не задачи доски. Закрытие — отметка done_at/done_by, отмена решения — удаление пункта.

type Row = Record<string, unknown>;

const optStr = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toTodo(row: Row): OwnerTodo {
  return OwnerTodoSchema.parse({
    id: Number(row.id),
    project_id: Number(row.project_id),
    task_id: optStr(row.task_id),
    text: String(row.text),
    created: String(row.created),
    done_at: optStr(row.done_at),
    done_by: optStr(row.done_by),
  });
}

export interface NewOwnerTodo {
  project_id: number;
  task_id?: string | null;
  text: string;
  created?: string;
}

const NewOwnerTodoSchema = OwnerTodoSchema.omit({ id: true, done_at: true, done_by: true });

/** Новое дело владельца; текст обрезается по краям, пустой текст и неверные поля — ошибка схемы. */
export function addOwnerTodo(db: DatabaseSync, todo: NewOwnerTodo): OwnerTodo {
  const t = NewOwnerTodoSchema.parse({ ...todo, task_id: todo.task_id ?? null, text: todo.text.trim(), created: todo.created ?? nowSecond() });
  const res = db
    .prepare("INSERT INTO owner_todos (project_id, task_id, text, created) VALUES (?, ?, ?, ?)")
    .run(t.project_id, t.task_id, t.text, t.created);
  return getOwnerTodo(db, Number(res.lastInsertRowid))!;
}

export function getOwnerTodo(db: DatabaseSync, id: number): OwnerTodo | undefined {
  const row = db.prepare("SELECT * FROM owner_todos WHERE id = ?").get(id) as Row | undefined;
  return row ? toTodo(row) : undefined;
}

/** Дела проекта (без projectId — всех проектов), новые сверху; open — только незакрытые. */
export function listOwnerTodos(db: DatabaseSync, projectId?: number, opts: { open?: boolean } = {}): OwnerTodo[] {
  const where: string[] = [];
  const params: number[] = [];
  if (projectId !== undefined) {
    where.push("project_id = ?");
    params.push(projectId);
  }
  if (opts.open) where.push("done_at IS NULL");
  const sql = `SELECT * FROM owner_todos${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created DESC, id DESC`;
  return (db.prepare(sql).all(...params) as Row[]).map(toTodo);
}

/** Отметить дело закрытым; повторная отметка не меняет первую. Нет дела — undefined. */
export function doneOwnerTodo(db: DatabaseSync, id: number, by: string, time = nowSecond()): OwnerTodo | undefined {
  db.prepare("UPDATE owner_todos SET done_at = ?, done_by = ? WHERE id = ? AND done_at IS NULL").run(time, by, id);
  return getOwnerTodo(db, id);
}

/** Удалить дело (отмена решения автопилота); false — дела не было. */
export function removeOwnerTodo(db: DatabaseSync, id: number): boolean {
  return Number(db.prepare("DELETE FROM owner_todos WHERE id = ?").run(id).changes) > 0;
}
