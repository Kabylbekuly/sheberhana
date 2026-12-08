import type { DatabaseSync } from "node:sqlite";
import { LensFindingSchema, TaskEventSchema, TaskSchema, TaskDetailSchema, cardBodyGaps, cardIncomplete, cardIncompleteFrom } from "@sheberhana/shared";
import type { Complexity, LensFinding, Task, TaskDetail, TaskEvent, TaskEventKind, TaskStatus } from "@sheberhana/shared";
import { eventKind } from "../core/event-kind.ts";
import { rethrowConflict, withTx } from "./tx.ts";
import { whoName } from "./users.ts";

type Row = Record<string, unknown>;
type SqlValue = string | number | null;
export type TaskPatch = Omit<Partial<Task>, "complexity" | "parent_id" | "estimate_min" | "assignee_user_id" | "closed_by"> & {
  /** null — снять назначение человеку (SPR-46). */
  assignee_user_id?: number | null;
  /** null — снять отметку, кто закрыл. */
  closed_by?: number | null;
  /** null — убрать оценку. */
  estimate_min?: number | null;
  body?: string;
  /** null — отвязать от родителя. */
  parent_id?: string | null;
  /** null — сбросить сложность. */
  complexity?: Complexity | null;
  /** Находки линз последнего раунда; null — линзы не смотрели. */
  lens_findings?: LensFinding[] | null;
};

const OPTIONAL = ["pr_number", "pr_url", "pr_return_owner", "max_turns", "engine", "model", "owner", "hold_reason", "merged", "reviewer", "complexity", "estimate_min", "plan_id", "parent_id", "assignee_user_id", "closed_by"] as const;
/** Галочки строгости задачи (миграция 20261215-trust-strict_flags): INTEGER 0/1 ↔ boolean. */
const STRICT_FLAGS = ["strict_tests", "strict_security", "verify_agent"] as const;
const NULLABLE_TEXT = ["owner", "reviewer", "hold_reason", "merged"] as const;
const PLAIN = [
  "pr_number", "pr_url", "pr_return_owner",
  "title", "sprint", "area", "priority", "status", "branch", "returns", "cost", "tokens",
  "max_turns", "engine", "model", "owner", "reviewer", "hold_reason", "merged", "created", "updated", "body", "parent_id",
  "kind", "assignee_user_id", "closed_by",
] as const;

// Подзадачи родителя: архивные не входят ни в total, ни в done.
function childCounts(db: DatabaseSync, projectId: unknown, id: unknown): { total: number; done: number } | undefined {
  const r = db
    .prepare(
      `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done
       FROM tasks WHERE project_id = ? AND parent_id = ? AND status != 'old'`,
    )
    .get(projectId as number, id as string);
  const total = Number(r?.total ?? 0);
  return total > 0 ? { total, done: Number(r?.done ?? 0) } : undefined;
}

type Counts = Map<string, { total: number; done: number }>;

// Один запрос на весь список (число запросов не зависит от числа задач).
function allChildCounts(db: DatabaseSync): Counts {
  const rows = db
    .prepare(
      `SELECT project_id, parent_id, COUNT(*) AS total, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done
       FROM tasks WHERE parent_id IS NOT NULL AND status != 'old' GROUP BY project_id, parent_id`,
    )
    .all();
  return new Map(rows.map((r) => [`${r.project_id}\u0000${r.parent_id}`, { total: Number(r.total), done: Number(r.done) }]));
}

type Actuals = Map<string, number>;

const pairKey = (projectId: unknown, id: unknown) => `${projectId}\u0000${id}`;

// Факт: сумма запусков исполнителя (с возвратами) в секундах, по закрытым задачам; один запрос на весь список.
function allActualSeconds(db: DatabaseSync): Actuals {
  const rows = db
    .prepare(
      `SELECT r.project_id, r.task_id, SUM(r.seconds) AS s FROM runs r
       JOIN tasks t ON t.project_id = r.project_id AND t.id = r.task_id
       WHERE r.role = 'worker' AND t.status = 'done' GROUP BY r.project_id, r.task_id`,
    )
    .all();
  return new Map(rows.map((r) => [pairKey(r.project_id, r.task_id), Number(r.s)]));
}

function actualSeconds(db: DatabaseSync, projectId: unknown, id: unknown): number {
  const r = db
    .prepare("SELECT COALESCE(SUM(seconds), 0) AS s FROM runs WHERE project_id = ? AND task_id = ? AND role = 'worker'")
    .get(projectId as number, id as string);
  return Number(r?.s ?? 0);
}

// Списки читают задачи без тела и находок линз: тела всех задач — миллионы символов, а списку от тела нужна только
// отметка «карточка не заполнена» — её часть по телу хранится в card_gaps (журнал помех № 15). Столбцы — из схемы,
// один раз на базу (запросы сводок считаются), чтобы новый столбец задачи не потерялся в списках; migrate
// сбрасывает запомненное (forgetTaskColumns) — база, которую мигрируют на ходу, читается по нынешней схеме.
const LIST_SKIP = new Set(["body", "lens_findings"]);
const columnsOf = new WeakMap<DatabaseSync, string[]>();

function taskColumns(db: DatabaseSync): string[] {
  let cols = columnsOf.get(db);
  if (cols === undefined) {
    cols = (db.prepare("SELECT name FROM pragma_table_info('tasks')").all() as Row[]).map((r) => String(r.name));
    columnsOf.set(db, cols);
  }
  return cols;
}

/** Забыть столбцы задачи базы (после миграции схемы). */
export function forgetTaskColumns(db: DatabaseSync): void {
  columnsOf.delete(db);
}

/** Столбцы задачи для списков, через запятую; alias — с префиксом таблицы («t.»). */
function listColumns(db: DatabaseSync, alias = ""): string {
  return taskColumns(db)
    .filter((n) => !LIST_SKIP.has(n))
    .map((n) => `${alias}"${n}"`)
    .join(", ");
}

/**
 * «Карточка не заполнена»: по телу, если строка с телом (одна задача); иначе по сохранённой части card_gaps; отметка
 * сброшена (тело правили мимо db/tasks.ts) — по телу этой задачи отдельным запросом.
 */
function incompleteOf(db: DatabaseSync, row: Row, scope: string[]): string | null {
  if (typeof row.body === "string") return cardIncomplete(scope, row.body);
  if (typeof row.card_gaps === "string") return cardIncompleteFrom(scope, row.card_gaps);
  const r = db.prepare("SELECT body FROM tasks WHERE project_id = ? AND id = ?").get(row.project_id as number, row.id as string);
  return cardIncomplete(scope, typeof r?.body === "string" ? r.body : "");
}

/** Досчитать card_gaps задачам без отметки (старые задачи, тело правили мимо db/tasks.ts); вернуть сколько. */
export function fillCardGaps(db: DatabaseSync): number {
  if (!taskColumns(db).includes("card_gaps")) return 0;
  const rows = db.prepare("SELECT project_id, id, body FROM tasks WHERE card_gaps IS NULL").all() as Row[];
  if (rows.length === 0) return 0;
  const upd = db.prepare("UPDATE tasks SET card_gaps = ? WHERE project_id = ? AND id = ?");
  withTx(db, () => {
    for (const r of rows) upd.run(cardBodyGaps(typeof r.body === "string" ? r.body : ""), r.project_id as number, r.id as string);
  });
  return rows.length;
}

/**
 * Записать часть отметки по телу после записи тела (триггер миграции сбрасывает её при каждой смене тела).
 * База до миграции card_gaps (тесты миграций) — нечего писать: списки возьмут тело сами.
 */
function storeCardGaps(db: DatabaseSync, projectId: number, id: string, body: string): void {
  if (!taskColumns(db).includes("card_gaps")) return;
  db.prepare("UPDATE tasks SET card_gaps = ? WHERE project_id = ? AND id = ?").run(cardBodyGaps(body), projectId, id);
}

function toTasks(db: DatabaseSync, rows: Row[]): Task[] {
  const counts = allChildCounts(db);
  const actuals = allActualSeconds(db);
  return rows.map((r) => toTask(db, r, counts, actuals));
}

function toTask(db: DatabaseSync, row: Row, counts?: Counts, actuals?: Actuals): Task {
  const scope = JSON.parse(row.scope as string) as string[];
  const obj: Record<string, unknown> = {
    id: row.id,
    project_id: row.project_id,
    title: row.title,
    sprint: row.sprint,
    area: row.area,
    priority: row.priority,
    status: row.status,
    branch: row.branch,
    scope,
    depends_on: JSON.parse(row.depends_on as string),
    check: row.check_cmd,
    cost: row.cost,
    tokens: row.tokens,
    returns: row.returns,
    incomplete: incompleteOf(db, row, scope),
    created: row.created,
    updated: row.updated,
  };
  for (const key of OPTIONAL) if (row[key] !== null && row[key] !== undefined) obj[key] = row[key];
  if (row.complexity_auto === 1) obj.complexity_auto = true;
  if (row.lenses_pending === 1) obj.lenses_pending = true;
  if (row.kind === "human") obj.kind = "human";
  for (const key of STRICT_FLAGS) if (row[key] !== undefined) obj[key] = row[key] === 1;
  if (row.pr_number != null) obj.pr_ready = row.pr_ready === 1;
  if (row.status === "done") {
    const secs = actuals ? (actuals.get(pairKey(row.project_id, row.id)) ?? 0) : actualSeconds(db, row.project_id, row.id);
    obj.actual_min = Math.round(secs / 60);
  }
  const children = counts ? counts.get(`${row.project_id}\u0000${row.id}`) : childCounts(db, row.project_id, row.id);
  if (children) obj.children = children;
  return TaskSchema.parse(obj);
}

function toEvent(row: Row): TaskEvent {
  const obj: Record<string, unknown> = { id: row.id, task_id: row.task_id, time: row.time, who: row.who, text: row.text };
  if (typeof row.kind === "string" && row.kind !== "") obj.kind = row.kind;
  return TaskEventSchema.parse(obj);
}

/** Имя человека к подписи `user:<id>` (SPR-46): берётся при выдаче, чтобы переименование было видно и в старых записях. */
function withWhoName(db: DatabaseSync, e: TaskEvent): TaskEvent {
  const name = e.who.startsWith("user:") ? whoName(db, e.who) : undefined;
  return name === undefined ? e : { ...e, who_name: name };
}

export function getTask(db: DatabaseSync, projectId: number, id: string): Task | undefined {
  const row = db.prepare("SELECT * FROM tasks WHERE project_id = ? AND id = ?").get(projectId, id);
  return row ? toTask(db, row) : undefined;
}

export function insertTask(db: DatabaseSync, task: Task, body: string): Task {
  try {
    db.prepare(
      `INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, owner, reviewer, branch, scope, depends_on,
         check_cmd, engine, model, max_turns, hold_reason, merged, returns, cost, tokens, body, created, updated,
         complexity, complexity_auto, plan_id, parent_id, estimate_min)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      task.project_id,
      task.id,
      task.title,
      task.sprint,
      task.area,
      task.priority,
      task.status,
      task.owner ?? null,
      task.reviewer ?? null,
      task.branch,
      JSON.stringify(task.scope),
      JSON.stringify(task.depends_on),
      task.check,
      task.engine ?? null,
      task.model ?? null,
      task.max_turns ?? null,
      task.hold_reason ?? null,
      task.merged ?? null,
      task.returns,
      task.cost,
      task.tokens,
      body,
      task.created,
      task.updated,
      task.complexity ?? null,
      task.complexity_auto ? 1 : 0,
      task.plan_id ?? null,
      task.parent_id ?? null,
      task.estimate_min ?? null,
    );
  } catch (err) {
    rethrowConflict(err, `Задача ${task.id}`);
  }
  storeCardGaps(db, task.project_id, task.id, body);
  // база до миграции галочек (тесты миграций) — нечего писать
  const flags = STRICT_FLAGS.filter((k) => task[k] === true && taskColumns(db).includes(k));
  if (flags.length > 0) {
    db.prepare(`UPDATE tasks SET ${flags.map((k) => `${k} = 1`).join(", ")} WHERE project_id = ? AND id = ?`).run(task.project_id, task.id);
  }
  return getTask(db, task.project_id, task.id)!;
}

export function getTaskDetail(db: DatabaseSync, projectId: number, id: string): TaskDetail | undefined {
  const row = db.prepare("SELECT * FROM tasks WHERE project_id = ? AND id = ?").get(projectId, id);
  if (!row) return undefined;
  const findings = findingsOf(row.lens_findings);
  return TaskDetailSchema.parse({
    ...toTask(db, row),
    body: row.body,
    events: listEvents(db, projectId, id),
    ...(findings ? { findings } : {}),
  });
}

/** Находки линз из колонки; NULL (линзы не смотрели) или испорченная строка — undefined, битые записи пропускаются. */
function findingsOf(v: unknown): LensFinding[] | undefined {
  if (typeof v !== "string" || v === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  return parsed.flatMap((f) => {
    const r = LensFindingSchema.safeParse(f);
    return r.success ? [r.data] : [];
  });
}

/** Находки линз задачи (последний раунд); undefined — линзы задачу не смотрели. */
export function getTaskFindings(db: DatabaseSync, projectId: number, id: string): LensFinding[] | undefined {
  const row = db.prepare("SELECT lens_findings FROM tasks WHERE project_id = ? AND id = ?").get(projectId, id);
  return row ? findingsOf(row.lens_findings) : undefined;
}

/** Задачи с флагом «линзы идут» в review или done — по всем проектам (перезапуск линз после остановки). */
export function listLensesPending(db: DatabaseSync): { project_id: number; id: string }[] {
  return db
    .prepare("SELECT project_id, id FROM tasks WHERE lenses_pending = 1 AND status IN ('review', 'done') ORDER BY project_id, id")
    .all()
    .map((r) => ({ project_id: Number(r.project_id), id: String(r.id) }));
}

export function listAllTasks(
  db: DatabaseSync,
  filter?: { status?: TaskStatus[]; projectIds?: number[]; archived?: boolean },
): Task[] {
  const statuses = filter?.status;
  const projectIds = filter?.projectIds;
  if ((statuses && statuses.length === 0) || (projectIds && projectIds.length === 0)) return [];
  let sql = `SELECT ${listColumns(db, "t.")} FROM tasks t JOIN projects p ON p.id = t.project_id WHERE 1 = 1`;
  const params: SqlValue[] = [];
  if (!filter?.archived) sql += " AND p.archived = 0";
  if (statuses) {
    sql += ` AND t.status IN (${statuses.map(() => "?").join(", ")})`;
    params.push(...statuses);
  }
  if (projectIds) {
    sql += ` AND t.project_id IN (${projectIds.map(() => "?").join(", ")})`;
    params.push(...projectIds);
  }
  sql += " ORDER BY t.project_id, t.priority, t.id";
  return toTasks(db, db.prepare(sql).all(...params));
}

export function listTasks(
  db: DatabaseSync,
  projectId: number,
  filter?: { status?: TaskStatus[]; parent?: string },
): Task[] {
  const statuses = filter?.status;
  if (statuses && statuses.length === 0) return [];
  let sql = `SELECT ${listColumns(db)} FROM tasks WHERE project_id = ?`;
  const params: SqlValue[] = [projectId];
  if (filter?.parent !== undefined) {
    sql += " AND parent_id = ?";
    params.push(filter.parent);
  }
  if (statuses) {
    sql += ` AND status IN (${statuses.map(() => "?").join(", ")})`;
    params.push(...statuses);
  }
  sql += " ORDER BY priority, id";
  return toTasks(db, db.prepare(sql).all(...params));
}

/** Задачи проекта, созданные планом. */
export function listPlanTasks(db: DatabaseSync, projectId: number, planId: number): Task[] {
  return toTasks(
    db,
    db.prepare(`SELECT ${listColumns(db)} FROM tasks WHERE project_id = ? AND plan_id = ? ORDER BY priority, id`).all(projectId, planId),
  );
}

/** Удаляет только черновики плана в проекте (журнал — каскадом); возвращает их ID. */
export function deletePlanDrafts(db: DatabaseSync, projectId: number, planId: number): string[] {
  return db
    .prepare("DELETE FROM tasks WHERE project_id = ? AND plan_id = ? AND status = 'draft' RETURNING id")
    .all(projectId, planId)
    .map((r) => String(r.id))
    .sort();
}

function buildSet(patch: TaskPatch): { sets: string[]; values: SqlValue[] } {
  const sets: string[] = [];
  const values: SqlValue[] = [];
  const src = patch as Record<string, unknown>;
  for (const col of PLAIN) {
    let v = src[col];
    if (v === undefined) continue;
    if ((NULLABLE_TEXT as readonly string[]).includes(col) && v === "") v = null;
    sets.push(`${col} = ?`);
    values.push(v as SqlValue);
  }
  if (patch.complexity !== undefined) {
    sets.push("complexity = ?");
    values.push(patch.complexity);
  }
  if (patch.estimate_min !== undefined) {
    sets.push("estimate_min = ?");
    values.push(patch.estimate_min);
  }
  if (patch.complexity_auto !== undefined) {
    sets.push("complexity_auto = ?");
    values.push(patch.complexity_auto ? 1 : 0);
  }
  if (patch.lenses_pending !== undefined) {
    sets.push("lenses_pending = ?");
    values.push(patch.lenses_pending ? 1 : 0);
  }
  for (const key of STRICT_FLAGS) {
    if (patch[key] === undefined) continue;
    sets.push(`${key} = ?`);
    values.push(patch[key] ? 1 : 0);
  }
  if (patch.pr_ready !== undefined) {
    sets.push("pr_ready = ?");
    values.push(patch.pr_ready ? 1 : 0);
  }
  if (patch.lens_findings !== undefined) {
    sets.push("lens_findings = ?");
    values.push(patch.lens_findings === null ? null : JSON.stringify(patch.lens_findings));
  }
  if (patch.check !== undefined) {
    sets.push("check_cmd = ?");
    values.push(patch.check);
  }
  if (patch.scope !== undefined) {
    sets.push("scope = ?");
    values.push(JSON.stringify(patch.scope));
  }
  if (patch.depends_on !== undefined) {
    sets.push("depends_on = ?");
    values.push(JSON.stringify(patch.depends_on));
  }
  if (sets.length === 0) sets.push("id = id");
  return { sets, values };
}

export function updateTask(db: DatabaseSync, projectId: number, id: string, patch: TaskPatch): Task {
  const { sets, values } = buildSet(patch);
  db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE project_id = ? AND id = ?`).run(...values, projectId, id);
  if (patch.body !== undefined) storeCardGaps(db, projectId, id, patch.body);
  const task = getTask(db, projectId, id);
  if (!task) throw new Error(`Задача ${id} не найдена в проекте ${projectId}`);
  return task;
}

export function updateTaskIf(
  db: DatabaseSync,
  projectId: number,
  id: string,
  expectStatus: TaskStatus[],
  patch: TaskPatch,
): Task | undefined {
  if (expectStatus.length === 0) return undefined;
  const { sets, values } = buildSet(patch);
  const res = db
    .prepare(
      `UPDATE tasks SET ${sets.join(", ")} WHERE project_id = ? AND id = ? AND status IN (${expectStatus.map(() => "?").join(", ")})`,
    )
    .run(...values, projectId, id, ...expectStatus);
  if (Number(res.changes) === 0) return undefined;
  if (patch.body !== undefined) storeCardGaps(db, projectId, id, patch.body);
  return getTask(db, projectId, id);
}

export function addEvent(
  db: DatabaseSync,
  projectId: number,
  taskId: string,
  time: string,
  who: string,
  text: string,
  kind?: TaskEventKind,
  runId?: number,
): TaskEvent {
  const res = db
    .prepare("INSERT INTO task_events (project_id, task_id, time, who, text, kind, run_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(projectId, taskId, time, who, text, kind ?? eventKind(text, who), runId ?? null);
  return withWhoName(db, toEvent(db.prepare("SELECT * FROM task_events WHERE id = ?").get(Number(res.lastInsertRowid))!));
}

export function listEvents(db: DatabaseSync, projectId: number, taskId: string): TaskEvent[] {
  return db
    .prepare("SELECT * FROM task_events WHERE project_id = ? AND task_id = ? ORDER BY id")
    .all(projectId, taskId)
    .map(toEvent)
    .map((e) => withWhoName(db, e));
}
