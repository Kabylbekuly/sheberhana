import type { DatabaseSync } from "node:sqlite";
import {
  CHAT_EXCERPT_MAX,
  ChatLinkKindSchema,
  ChatLinkSchema,
  ChatLinkStatusSchema,
  ChatLinksViewSchema,
  DateTimeSecSchema,
  TaskIdSchema,
} from "@sheberhana/shared";
import type { ChatLink, ChatLinkKind, ChatLinkStatus, ChatLinksView, ChatLinkTask, ChatLinkPlan, ChatConfirm } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { titleFromText } from "../planning/title.ts";
import { DbError, withTx } from "./tx.ts";

// Связи чата с доской (таблица chat_links, миграция 20261206-spr-59-server-chat_links): задача или план, родившиеся
// в чате, и сообщения, из которых они родились. Значения проверяются схемами @sheberhana/shared до записи; ссылки на чат,
// сообщения, задачу и план сверяются с проектом чата; наружу уходит DbError.

type Row = Record<string, unknown>;
type Param = string | number | null;

const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function checkId(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new DbError("invalid", `неверный ${what}: ${String(value)}`);
  }
  return value;
}

function checkTime(time: string): string {
  if (!DateTimeSecSchema.safeParse(time).success) {
    throw new DbError("invalid", `время не в формате YYYY-MM-DD HH:MM:SS: ${String(time)}`);
  }
  return time;
}

function checkTaskId(value: unknown): string {
  const res = TaskIdSchema.safeParse(value);
  if (!res.success) throw new DbError("invalid", `неверный id задачи: ${String(value)}`);
  return res.data;
}

function parseIds(raw: unknown): number[] {
  try {
    const v = JSON.parse(String(raw)) as unknown;
    return Array.isArray(v) ? v.filter((x): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0) : [];
  } catch {
    return [];
  }
}

function toLink(row: Row): ChatLink {
  return ChatLinkSchema.parse({
    id: Number(row.id),
    chat_id: Number(row.chat_id),
    project_id: Number(row.project_id),
    kind: String(row.kind),
    status: String(row.status),
    message_ids: parseIds(row.message_ids),
    excerpt: String(row.excerpt),
    request_message_id: numOrNull(row.request_message_id),
    task_id: strOrNull(row.task_id),
    plan_id: numOrNull(row.plan_id),
    card_message_id: numOrNull(row.card_message_id),
    error: String(row.error),
    created: String(row.created),
    updated: String(row.updated),
  });
}

function checkMessages(db: DatabaseSync, chatId: number, ids: number[], what: string): void {
  if (ids.length === 0) return;
  const found = db
    .prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id = ? AND id IN (SELECT value FROM json_each(?))")
    .get(chatId, JSON.stringify(ids)) as Row;
  if (Number(found.n) !== ids.length) throw new DbError("invalid", `${what}: сообщения не из чата ${chatId}`);
}

function checkTask(db: DatabaseSync, projectId: number, taskId: string): void {
  if (!db.prepare("SELECT 1 FROM tasks WHERE project_id = ? AND id = ?").get(projectId, taskId)) {
    throw new DbError("not_found", `задача ${taskId} не найдена в проекте ${projectId}`);
  }
}

function checkPlan(db: DatabaseSync, projectId: number, planId: number): void {
  if (!db.prepare("SELECT 1 FROM plans WHERE id = ? AND project_id = ?").get(planId, projectId)) {
    throw new DbError("not_found", `план ${planId} не найден в проекте ${projectId}`);
  }
}

function checkExcerpt(excerpt: unknown): string {
  if (typeof excerpt !== "string" || excerpt.length > CHAT_EXCERPT_MAX) {
    throw new DbError("invalid", `отрывок — строка до ${CHAT_EXCERPT_MAX} символов`);
  }
  return excerpt;
}

// ── запись и чтение связей

export interface InsertChatLinkInput {
  chat_id: number;
  kind: ChatLinkKind;
  status: ChatLinkStatus;
  message_ids?: number[];
  excerpt?: string;
  request_message_id?: number | null;
  task_id?: string | null;
  plan_id?: number | null;
  card_message_id?: number | null;
  error?: string;
  time?: string;
}

/** Новая связь чата; проект берётся из чата. Статус обязателен — ставится явно, без DEFAULT. */
export function insertChatLink(db: DatabaseSync, input: InsertChatLinkInput): ChatLink {
  const chatId = checkId(input.chat_id, "chat_id");
  const kind = ChatLinkKindSchema.safeParse(input.kind);
  if (!kind.success) throw new DbError("invalid", `неверный вид связи: ${String(input.kind)}`);
  const status = ChatLinkStatusSchema.safeParse(input.status);
  if (!status.success) throw new DbError("invalid", `неверный статус связи: ${String(input.status)}`);
  const ids = [...new Set((input.message_ids ?? []).map((id) => checkId(id, "id сообщения")))];
  const excerpt = checkExcerpt(input.excerpt ?? "");
  const requestId = input.request_message_id == null ? null : checkId(input.request_message_id, "request_message_id");
  const taskId = input.task_id == null ? null : checkTaskId(input.task_id);
  const planId = input.plan_id == null ? null : checkId(input.plan_id, "plan_id");
  const cardId = input.card_message_id == null ? null : checkId(input.card_message_id, "card_message_id");
  const error = String(input.error ?? "");
  const at = checkTime(input.time ?? nowSecond());
  return withTx(db, () => {
    const chat = db.prepare("SELECT project_id FROM chats WHERE id = ?").get(chatId) as Row | undefined;
    if (!chat) throw new DbError("not_found", `чат ${chatId} не найден`);
    const projectId = Number(chat.project_id);
    checkMessages(db, chatId, ids, "message_ids");
    if (requestId !== null) checkMessages(db, chatId, [requestId], "request_message_id");
    if (cardId !== null) checkMessages(db, chatId, [cardId], "card_message_id");
    if (taskId !== null) checkTask(db, projectId, taskId);
    if (planId !== null) checkPlan(db, projectId, planId);
    const res = db
      .prepare(
        `INSERT INTO chat_links (chat_id, project_id, kind, status, message_ids, excerpt, request_message_id, task_id, plan_id,
           card_message_id, error, created, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(chatId, projectId, kind.data, status.data, JSON.stringify(ids), excerpt, requestId, taskId, planId, cardId, error, at, at);
    return toLink(db.prepare("SELECT * FROM chat_links WHERE id = ?").get(Number(res.lastInsertRowid)) as Row);
  });
}

/** Связь по id; projectId задан — только из этого проекта. */
export function getChatLink(db: DatabaseSync, id: number, projectId?: number): ChatLink | undefined {
  const row = db.prepare("SELECT * FROM chat_links WHERE id = ?").get(id) as Row | undefined;
  if (!row || (projectId !== undefined && Number(row.project_id) !== projectId)) return undefined;
  return toLink(row);
}

export interface UpdateChatLinkInput {
  status?: ChatLinkStatus;
  task_id?: string | null;
  plan_id?: number | null;
  card_message_id?: number | null;
  error?: string;
  time?: string;
}

/** Правка связи; несуществующая — undefined. Новые задача, план и карточка сверяются с проектом и чатом связи. */
export function updateChatLink(db: DatabaseSync, id: number, patch: UpdateChatLinkInput): ChatLink | undefined {
  const at = checkTime(patch.time ?? nowSecond());
  if (patch.status !== undefined && !ChatLinkStatusSchema.safeParse(patch.status).success) {
    throw new DbError("invalid", `неверный статус связи: ${String(patch.status)}`);
  }
  return withTx(db, () => {
    const cur = getChatLink(db, id);
    if (!cur) return undefined;
    const sets: string[] = [];
    const params: Param[] = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.task_id !== undefined) {
      const taskId = patch.task_id === null ? null : checkTaskId(patch.task_id);
      if (taskId !== null) checkTask(db, cur.project_id, taskId);
      sets.push("task_id = ?");
      params.push(taskId);
    }
    if (patch.plan_id !== undefined) {
      const planId = patch.plan_id === null ? null : checkId(patch.plan_id, "plan_id");
      if (planId !== null) checkPlan(db, cur.project_id, planId);
      sets.push("plan_id = ?");
      params.push(planId);
    }
    if (patch.card_message_id !== undefined) {
      const cardId = patch.card_message_id === null ? null : checkId(patch.card_message_id, "card_message_id");
      if (cardId !== null) checkMessages(db, cur.chat_id, [cardId], "card_message_id");
      sets.push("card_message_id = ?");
      params.push(cardId);
    }
    if (patch.error !== undefined) {
      sets.push("error = ?");
      params.push(String(patch.error));
    }
    sets.push("updated = ?");
    params.push(at);
    db.prepare(`UPDATE chat_links SET ${sets.join(", ")} WHERE id = ?`).run(...params, id);
    return getChatLink(db, id);
  });
}

/** Связи чата от старых к новым. */
export function listChatLinks(db: DatabaseSync, chatId: number): ChatLink[] {
  return (db.prepare("SELECT * FROM chat_links WHERE chat_id = ? ORDER BY id ASC").all(chatId) as Row[]).map(toLink);
}

/**
 * Чаты, с которыми связана задача: связь прямо по задаче, через план задачи, через родителя
 * или через план родителя. Одним запросом; без повторов, по возрастанию id.
 */
export function chatsForTask(db: DatabaseSync, projectId: number, taskId: string): number[] {
  const rows = db
    .prepare(
      `WITH t AS (
         SELECT t.id, t.plan_id, t.parent_id, p.plan_id AS parent_plan_id
         FROM tasks t LEFT JOIN tasks p ON p.project_id = t.project_id AND p.id = t.parent_id
         WHERE t.project_id = ? AND t.id = ?
       )
       SELECT DISTINCT l.chat_id FROM chat_links l, t
       WHERE l.project_id = ?
         AND (l.task_id = t.id OR l.task_id = t.parent_id OR l.plan_id = t.plan_id OR l.plan_id = t.parent_plan_id)
       ORDER BY l.chat_id`,
    )
    .all(projectId, taskId, projectId) as Row[];
  return rows.map((r) => Number(r.chat_id));
}

export type ChatStageName = "discussion" | "tasks" | "work" | "done";
export interface ChatStageInfo {
  stage: ChatStageName;
  merged: number;
  total: number;
  /** Расход связанных задач (включая архивные), USD. */
  tasks_cost_usd: number;
}

/**
 * Этап, «влито N из M» и расход задач для нескольких чатов одним запросом (без N+1).
 * Связанные задачи — прямые и задачи планов чата, без повторов. Архивные (old) в счёт N/M и этапа не идут, но их расход входит.
 * Этап: нет задач — discussion; все влиты — done; хотя бы одна work/review/hold или закрыта без слияния — work; иначе tasks.
 * Чат без связей есть в результате с нулями.
 */
export function chatStages(db: DatabaseSync, projectId: number, chatIds: number[]): Map<number, ChatStageInfo> {
  const out = new Map<number, ChatStageInfo>();
  for (const id of chatIds) out.set(id, { stage: "discussion", merged: 0, total: 0, tasks_cost_usd: 0 });
  if (chatIds.length === 0) return out;
  const ids = JSON.stringify(chatIds);
  const rows = db
    .prepare(
      `WITH lt AS (
         SELECT l.chat_id, l.task_id AS tid FROM chat_links l
         WHERE l.project_id = ? AND l.task_id IS NOT NULL AND l.chat_id IN (SELECT value FROM json_each(?))
         UNION
         SELECT l.chat_id, pt.id FROM chat_links l
         JOIN tasks pt ON pt.project_id = l.project_id AND pt.plan_id = l.plan_id
         WHERE l.project_id = ? AND l.plan_id IS NOT NULL AND l.chat_id IN (SELECT value FROM json_each(?))
       )
       SELECT lt.chat_id, t.status, t.merged, t.cost FROM lt
       JOIN tasks t ON t.project_id = ? AND t.id = lt.tid`,
    )
    .all(projectId, ids, projectId, ids, projectId) as Row[];
  const taken = new Set<number>();
  for (const r of rows) {
    const id = Number(r.chat_id);
    const info = out.get(id);
    if (!info) continue;
    info.tasks_cost_usd += Number(r.cost) || 0;
    if (r.status === "old") continue;
    info.total += 1;
    if (r.status === "done" && typeof r.merged === "string" && r.merged !== "") info.merged += 1;
    else if (r.status === "work" || r.status === "review" || r.status === "hold" || r.status === "done") taken.add(id);
  }
  for (const [id, info] of out) {
    info.tasks_cost_usd = Math.round(info.tasks_cost_usd * 1_000_000) / 1_000_000;
    info.stage = info.total === 0 ? "discussion" : info.merged === info.total ? "done" : taken.has(id) ? "work" : "tasks";
  }
  return out;
}

// ── живое состояние карточек и «Задачи чата»

const TASK_COLUMNS = `t.id, t.title, t.status, t.area, t.complexity, t.merged, t.plan_id, q.question AS q_question, q.options AS q_options`;

function toLinkTask(row: Row): ChatLinkTask {
  const task: ChatLinkTask = {
    id: String(row.id),
    title: String(row.title),
    status: row.status as ChatLinkTask["status"],
    area: String(row.area),
    complexity: (strOrNull(row.complexity) || null) as ChatLinkTask["complexity"],
  };
  if (typeof row.merged === "string" && row.merged !== "") task.merged = row.merged;
  if (typeof row.q_question === "string") {
    let options: string[] = [];
    try {
      const v = JSON.parse(String(row.q_options)) as unknown;
      if (Array.isArray(v)) options = v.map(String);
    } catch {
      options = [];
    }
    task.question = { question: row.q_question, options };
  }
  return task;
}

/**
 * Связи чата с живым состоянием задач и планов, и запросы подтверждения ключей MCP чата.
 * Фиксированное число запросов при любом числе связей (без N+1). Чат чужого проекта — пустой вид.
 */
export function chatLinksView(db: DatabaseSync, projectId: number, chatId: number): ChatLinksView {
  const links = (db.prepare("SELECT * FROM chat_links WHERE chat_id = ? AND project_id = ? ORDER BY id ASC").all(chatId, projectId) as Row[]).map(
    toLink,
  );
  const taskIds = [...new Set(links.map((l) => l.task_id).filter((x): x is string => x !== null))];
  const planIds = [...new Set(links.map((l) => l.plan_id).filter((x): x is number => x !== null))];

  const tasks = new Map<string, ChatLinkTask>();
  if (taskIds.length > 0) {
    const rows = db
      .prepare(
        `SELECT ${TASK_COLUMNS} FROM tasks t
         LEFT JOIN task_questions q ON q.project_id = t.project_id AND q.task_id = t.id
         WHERE t.project_id = ? AND t.id IN (SELECT value FROM json_each(?))`,
      )
      .all(projectId, JSON.stringify(taskIds)) as Row[];
    for (const r of rows) tasks.set(String(r.id), toLinkTask(r));
  }

  const plans = new Map<number, ChatLinkPlan>();
  if (planIds.length > 0) {
    const planRows = db
      .prepare("SELECT id, status, title, goal FROM plans WHERE project_id = ? AND id IN (SELECT value FROM json_each(?))")
      .all(projectId, JSON.stringify(planIds)) as Row[];
    for (const r of planRows) {
      const own = typeof r.title === "string" ? r.title.trim() : "";
      plans.set(Number(r.id), {
        id: Number(r.id),
        status: r.status as ChatLinkPlan["status"],
        title: own !== "" ? own : titleFromText(String(r.goal)),
        tasks: [],
      });
    }
    const planTasks = db
      .prepare(
        `SELECT ${TASK_COLUMNS} FROM tasks t
         LEFT JOIN task_questions q ON q.project_id = t.project_id AND q.task_id = t.id
         WHERE t.project_id = ? AND t.plan_id IN (SELECT value FROM json_each(?))
         ORDER BY t.id`,
      )
      .all(projectId, JSON.stringify(planIds)) as Row[];
    for (const r of planTasks) plans.get(Number(r.plan_id))?.tasks.push(toLinkTask(r));
  }

  const reqRows = db
    .prepare(
      `SELECT k.id AS key_id, r.id, r.tool, r.args, r.status, r.result
       FROM mcp_keys k LEFT JOIN mcp_requests r ON r.key_id = k.id
       WHERE k.chat_id = ? AND k.project_id = ?
       ORDER BY k.id, r.id`,
    )
    .all(chatId, projectId) as Row[];
  const confirms = new Map<number, ChatConfirm>();
  for (const r of reqRows) {
    const keyId = Number(r.key_id);
    let c = confirms.get(keyId);
    if (!c) {
      c = { key_id: keyId, requests: [] };
      confirms.set(keyId, c);
    }
    if (r.id === null || r.id === undefined) continue;
    let args: Record<string, unknown> = {};
    try {
      const v = JSON.parse(String(r.args)) as unknown;
      if (v && typeof v === "object" && !Array.isArray(v)) args = v as Record<string, unknown>;
    } catch {
      args = {};
    }
    c.requests.push({ id: Number(r.id), tool: String(r.tool), args, status: r.status as "pending", result: String(r.result) });
  }

  return ChatLinksViewSchema.parse({
    links: links.map((l) => ({
      ...l,
      task: l.task_id !== null ? (tasks.get(l.task_id) ?? null) : null,
      plan: l.plan_id !== null ? (plans.get(l.plan_id) ?? null) : null,
    })),
    confirms: [...confirms.values()],
  });
}
