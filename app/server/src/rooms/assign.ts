import type { DatabaseSync } from "node:sqlite";
import { OWNER_USER_ID, ProposeSplitSchema, SPLIT_MAX, SplitAssigneeSchema, SplitItemSchema, SplitItemsSchema, SplitKindSchema, topicCode } from "@sheberhana/shared";
import type { Agent, MemberRole, RoomMember, RoomMessage, SplitAssignee, SplitItem, SplitItemInput, SplitKind, SplitStatus, Task, Topic } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import { getAgent } from "../db/agents.ts";
import { addMessage, addSystemMessage, getRoom, getTopic, listMembers } from "../db/rooms.ts";
import { getTask } from "../db/tasks.ts";
import { DbError, withTx } from "../db/tx.ts";
import { getUser } from "../db/users.ts";
import type { ExtraAgentAction } from "./agent-actions.ts";
import { caseTask } from "./case.ts";
import { dutyChain } from "./duty.ts";

// Раскладка работы по эскалации (docs/TEAM-CHAT.md, «Участники и роли»: лид — «кому что», техлид — деление на задачи;
// SPR-46-SERVER-LEAD_ASSIGN). Обращение в escalated → техлид-агент действием propose_split предлагает пункты:
// заголовок, описание, scope/область (для ИИ), вид ai | human и исполнителя (агент по роли или человек по роли/имени).
// Лид (человек с ролью lead в комнате) или владелец правит и «Распределить» (applySplit): задачи с topic_id —
// ИИ черновиками или сразу new, человеческие new и назначены; тема → fixing, попытки сброшены, в теме итог.

type Row = Record<string, unknown>;

// Схемы пунктов раскладки — в общем пакете (shared/src/room-assign.ts); здесь реэкспорт для прежних импортов.
export { SPLIT_MAX, SplitKindSchema, SplitAssigneeSchema, SplitItemSchema, SplitItemsSchema };
export type { SplitKind, SplitAssignee, SplitItem, SplitItemInput };

export interface Split {
  id: number;
  topic_id: number;
  author: string;
  analysis: string;
  items: SplitItem[];
  status: SplitStatus;
  created: string;
  applied: string | null;
  applied_by: string | null;
}

function toSplit(r: Row): Split {
  let items: SplitItem[] = [];
  try {
    const parsed = SplitItemSchema.array().safeParse(JSON.parse(String(r.items)));
    if (parsed.success) items = parsed.data;
  } catch {
    /* битые пункты — пустой список */
  }
  return {
    id: Number(r.id),
    topic_id: Number(r.topic_id),
    author: String(r.author),
    analysis: String(r.analysis),
    items,
    status: String(r.status) as Split["status"],
    created: String(r.created),
    applied: r.applied === null ? null : String(r.applied),
    applied_by: r.applied_by === null ? null : String(r.applied_by),
  };
}

export function getSplit(db: DatabaseSync, id: number): Split | undefined {
  const r = db.prepare("SELECT * FROM room_splits WHERE id = ?").get(id) as Row | undefined;
  return r ? toSplit(r) : undefined;
}

/** Последнее предложение раскладки темы (любого статуса); нет — undefined. */
export function latestSplit(db: DatabaseSync, topicId: number): Split | undefined {
  const r = db.prepare("SELECT * FROM room_splits WHERE topic_id = ? ORDER BY id DESC LIMIT 1").get(topicId) as Row | undefined;
  return r ? toSplit(r) : undefined;
}

/** Новое предложение; прежнее открытое той же темы — replaced. */
export function saveSplit(db: DatabaseSync, s: { topic_id: number; author: string; analysis?: string; items: SplitItem[]; time: string }): Split {
  return withTx(db, () => {
    db.prepare("UPDATE room_splits SET status = 'replaced' WHERE topic_id = ? AND status = 'open'").run(s.topic_id);
    const r = db
      .prepare("INSERT INTO room_splits (topic_id, author, analysis, items, created) VALUES (?, ?, ?, ?, ?)")
      .run(s.topic_id, s.author, s.analysis ?? "", JSON.stringify(s.items), s.time);
    return getSplit(db, Number(r.lastInsertRowid))!;
  });
}

// ── кто исполнитель

export type Resolved = { kind: "human"; user_id: number; name: string } | { kind: "ai"; agent?: Agent };

function projectRole(db: DatabaseSync, projectId: number, userId: number): string | undefined {
  const r = db.prepare("SELECT role FROM project_members WHERE project_id = ? AND user_id = ?").get(projectId, userId) as Row | undefined;
  return r ? String(r.role) : undefined;
}

function memberUser(db: DatabaseSync, memberId: number): number | null {
  const r = db.prepare("SELECT user_id FROM room_members WHERE id = ?").get(memberId) as Row | undefined;
  return r && r.user_id !== null ? Number(r.user_id) : null;
}

/** Человек-исполнитель: user_id, имя (пользователь или участник чата) или роль (сначала дежурный, потом любой). */
function resolveHuman(db: DatabaseSync, projectId: number, roomId: number, a: SplitAssignee, now: string, what: string): Resolved {
  let uid: number | null = null;
  if (a.user_id !== undefined) uid = a.user_id;
  else if (a.name !== undefined) {
    const u = db.prepare("SELECT id FROM users WHERE lower(name) = lower(?) AND disabled = 0 ORDER BY id LIMIT 1").get(a.name) as Row | undefined;
    if (u) uid = Number(u.id);
    else {
      const m = listMembers(db, roomId).find((x) => x.kind === "human" && x.name.toLowerCase() === a.name!.toLowerCase());
      uid = m ? memberUser(db, m.id) : null;
    }
  } else if (a.role !== undefined) {
    const chain = dutyChain(db, roomId, a.role, now).flatMap((c) => (c.kind === "member" && c.member.kind === "human" ? [c.member] : []));
    const any = listMembers(db, roomId).filter((m) => m.kind === "human" && m.role === a.role);
    for (const m of [...chain, ...any]) {
      uid = memberUser(db, m.id);
      if (uid !== null) break;
    }
  }
  if (uid === null) throw new DbError("invalid", `«${what}»: кому назначить — нужен человек (user_id, имя или роль, где есть человек со входом)`);
  const u = getUser(db, uid);
  if (!u || u.disabled) throw new DbError("invalid", `«${what}»: пользователь ${uid} не найден или отключён`);
  const role = projectRole(db, projectId, u.id);
  if (u.id !== OWNER_USER_ID && role !== "owner" && role !== "member") throw new DbError("invalid", `«${what}»: ${u.name} не участник проекта — назначить нельзя`);
  return { kind: "human", user_id: u.id, name: u.name };
}

/** Агент для ИИ-задачи: agent_id или агент роли в комнате (сначала дежурный); нет — без агента (как обычно). */
function resolveAgent(db: DatabaseSync, roomId: number, a: SplitAssignee, now: string, what: string): Resolved {
  if (a.agent_id !== undefined) {
    const ag = getAgent(db, a.agent_id);
    if (!ag || ag.archived_at) throw new DbError("invalid", `«${what}»: агент ${a.agent_id} не найден или в архиве`);
    return { kind: "ai", agent: ag };
  }
  if (a.role !== undefined) {
    const m = dutyChain(db, roomId, a.role, now).find((c): c is { kind: "member"; member: RoomMember; why: "schedule" | "duty" | "agent" } => c.kind === "member" && c.member.kind === "agent");
    const ag = m?.member.agent_id ? getAgent(db, m.member.agent_id) : undefined;
    if (ag && !ag.archived_at) return { kind: "ai", agent: ag };
  }
  return { kind: "ai" };
}

export function resolveItem(db: DatabaseSync, projectId: number, roomId: number, item: SplitItem, now: string): Resolved {
  return item.kind === "human" ? resolveHuman(db, projectId, roomId, item.assignee, now, item.title) : resolveAgent(db, roomId, item.assignee, now, item.title);
}

/** Подпись исполнителя для предложения (не бросает: не нашли — «кому — решит лид»). */
function assigneeHint(db: DatabaseSync, projectId: number, roomId: number, item: SplitItem, now: string): string {
  try {
    const r = resolveItem(db, projectId, roomId, item, now);
    if (r.kind === "human") return `${r.name}${item.assignee.role ? ` (${item.assignee.role})` : ""}`;
    return r.agent ? `агент ${r.agent.name}` : item.assignee.role ? `агент роли ${item.assignee.role}` : "исполнитель-агент";
  } catch {
    return item.assignee.role ? `кто-то из ${item.assignee.role} — решит лид` : "кому — решит лид";
  }
}

/** Первая строка сообщения-предложения (для кнопки «Распределить» на сайте). */
export const SPLIT_MARK = "предложение раскладки";

export function formatSplit(db: DatabaseSync, projectId: number, roomId: number, s: Split, now: string): string {
  const lines = s.items.map((it, i) => {
    const kind = it.kind === "ai" ? "ИИ" : "человек";
    const where = it.kind === "ai" && it.scope.length > 0 ? ` · scope: ${it.scope.join(", ")}` : it.kind === "ai" && it.area ? ` · область ${it.area}` : "";
    return `${i + 1}. [${kind}] ${it.title}${where} → ${assigneeHint(db, projectId, roomId, it, now)}`;
  });
  return [`${SPLIT_MARK} №${s.id}:`, ...lines, "Распределяет лид или владелец: правьте пункты и «Распределить»."].join("\n");
}

// ── действие агента

/** Предложение раскладки — техлиду (и лиду-агенту) в эскалированном обращении. */
export const proposeSplitAction: ExtraAgentAction = {
  type: "propose_split",
  help:
    '{"type": "propose_split", "analysis": "причины кратко", "items": [{"title": "…", "body": "что сделать", "kind": "ai" или "human", ' +
    '"scope": ["путь/файл"], "area": "WEB", "assignee": {"role": "dev"} или {"name": "Имя"} или {"agent_id": 3}}]} — ' +
    "предложить раскладку работы по эскалации; распределяет лид или владелец",
  allowed: (role: MemberRole, topic: Topic | null) => (role === "techlead" || role === "lead") && topic?.kind === "case" && topic.status === "escalated",
  run(ctx, raw): RoomMessage[] {
    const r = ProposeSplitSchema.safeParse(raw);
    if (!r.success) {
      const issue = r.error.issues[0];
      throw new Error(`неверные поля — ${issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue?.message ?? "не по схеме"}`);
    }
    const topic = ctx.topic!;
    const room = getRoom(ctx.db, ctx.room_id)!;
    const s = saveSplit(ctx.db, { topic_id: topic.id, author: ctx.actor, analysis: r.data.analysis, items: r.data.items, time: ctx.time });
    const text = formatSplit(ctx.db, room.project_id, room.id, s, ctx.time);
    return [addMessage(ctx.db, ctx.actor, { room_id: ctx.room_id, topic_id: topic.id, author_role: ctx.role, text, kind: "action", run_id: ctx.run_id, time: ctx.time })];
  },
};

/** Действия раскладки для хода агента (rooms-agents.ts). */
export const ASSIGN_AGENT_ACTIONS: readonly ExtraAgentAction[] = [proposeSplitAction];

// ── «Распределить»

export interface ApplySplitInput {
  items: SplitItem[];
  /** ИИ-задачи сразу new (галочка), иначе черновиками. */
  publish?: boolean;
  /** Какое предложение применяется (станет applied). */
  split_id?: number;
}

export interface ApplySplitResult {
  topic: Topic;
  tasks: Task[];
}

/**
 * Применить раскладку. actor — участник комнаты (лид по имени или owner); права проверяет вызывающий (API).
 * Всё в одной транзакции: исполнители проверяются до создания задач, ошибка — ничего не создано.
 */
export function applySplit(deps: { db: DatabaseSync; board: Board }, topicId: number, actor: string, input: ApplySplitInput, time: string): ApplySplitResult {
  const { db, board } = deps;
  const items = SplitItemsSchema.parse(input.items);
  return withTx(db, () => {
    const t = getTopic(db, topicId);
    if (!t) throw new DbError("not_found", `тема ${topicId} не найдена`);
    if (t.kind !== "case" || t.status !== "escalated") throw new DbError("bad_move", `${topicCode(t)} в статусе «${t.status}»: распределить можно эскалированное обращение`);
    const room = getRoom(db, t.room_id)!;
    if (input.split_id !== undefined) {
      const s = getSplit(db, input.split_id);
      if (!s || s.topic_id !== t.id) throw new DbError("invalid", `предложения раскладки №${input.split_id} в теме нет`);
      if (s.status !== "open") throw new DbError("conflict", `предложение №${s.id} уже ${s.status === "applied" ? "применено" : "заменено"}`);
    }
    const resolved = items.map((it) => resolveItem(db, room.project_id, room.id, it, time));
    const tasks: Task[] = [];
    items.forEach((it, i) => {
      const r = resolved[i]!;
      const input2 = {
        title: it.title,
        body: it.body,
        ...(it.kind === "ai" && it.scope.length > 0 ? { scope: it.scope } : {}),
        ...(it.area ? { area: it.area } : {}),
        ...(r.kind === "human" ? { assignee_user_id: r.user_id } : {}),
      };
      let task = caseTask({ db, board }, t.id, actor, input2, time).task;
      if (r.kind === "ai" && r.agent) task = board.update(room.project_id, task.id, { engine: r.agent.engine, ...(r.agent.model ? { model: r.agent.model } : {}) });
      if (r.kind === "ai" && input.publish) board.ready(room.project_id, [task.id]);
      tasks.push(getTask(db, room.project_id, task.id)!);
    });
    db.prepare("UPDATE topics SET attempts = 0, updated = ? WHERE id = ?").run(time, t.id);
    if (input.split_id !== undefined) db.prepare("UPDATE room_splits SET status = 'applied', applied = ?, applied_by = ? WHERE id = ?").run(time, actor, input.split_id);
    else db.prepare("UPDATE room_splits SET status = 'replaced' WHERE topic_id = ? AND status = 'open'").run(t.id);
    const list = tasks.map((task, i) => {
      const r = resolved[i]!;
      const who = r.kind === "human" ? `@${r.name}` : r.agent ? `агент ${r.agent.name}` : "исполнители-агенты";
      return `${task.id} «${task.title}» → ${who}${r.kind === "ai" ? (task.status === "draft" ? " (черновик)" : "") : ""}`;
    });
    addSystemMessage(db, { room_id: t.room_id, topic_id: t.id, author_role: actor, text: `распределено: ${list.join("; ")}`, time });
    return { topic: getTopic(db, t.id)!, tasks };
  });
}
