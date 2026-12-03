import type { DatabaseSync } from "node:sqlite";
import { TOPIC_START_STATUS, TopicKindSchema, TopicPatchSchema, TopicSchema } from "@sheberhana/shared";
import type { Topic, TopicKind, TopicLink, TopicLinkKind, TopicPatch, TopicStatus } from "@sheberhana/shared";
import { canMove, isFinalStatus } from "../rooms/status.ts";
import { DbError, withTx } from "./tx.ts";
import { checkTime, getRoom, logTopicStatus, numOrNull, requireMember, strOrNull } from "./room-common.ts";
import type { Param, Row } from "./room-common.ts";
import { insertMessage } from "./room-messages.ts";

export type { TopicPatch };

// Темы комнаты, связи между темами и история статусов (topic_status_log).

// ── темы

function toTopic(r: Row): Topic {
  return TopicSchema.parse({
    id: Number(r.id),
    room_id: Number(r.room_id),
    num: Number(r.num),
    kind: String(r.kind),
    title: String(r.title),
    status: String(r.status),
    author: String(r.author),
    owner: strOrNull(r.owner),
    brief: String(r.brief),
    due: strOrNull(r.due),
    conclusion: strOrNull(r.conclusion),
    decision_num: numOrNull(r.decision_num),
    plan_id: numOrNull(r.plan_id),
    orchestra_id: numOrNull(r.orchestra_id),
    severity: strOrNull(r.severity),
    env: strOrNull(r.env),
    attempts: Number(r.attempts),
    reopened_from: numOrNull(r.reopened_from),
    created: String(r.created),
    updated: String(r.updated),
    closed: strOrNull(r.closed),
  });
}

export function getTopic(db: DatabaseSync, id: number): Topic | undefined {
  const r = db.prepare("SELECT * FROM topics WHERE id = ?").get(id) as Row | undefined;
  return r ? toTopic(r) : undefined;
}

export function getTopicByNum(db: DatabaseSync, roomId: number, num: number): Topic | undefined {
  const r = db.prepare("SELECT * FROM topics WHERE room_id = ? AND num = ?").get(roomId, num) as Row | undefined;
  return r ? toTopic(r) : undefined;
}

export interface TopicFilter {
  kind?: TopicKind;
  status?: TopicStatus[];
}

/** Темы комнаты, новые первыми (по num убыванию). */
export function listTopics(db: DatabaseSync, roomId: number, filter: TopicFilter = {}): Topic[] {
  const where = ["room_id = ?"];
  const params: Param[] = [roomId];
  if (filter.kind !== undefined) {
    where.push("kind = ?");
    params.push(filter.kind);
  }
  if (filter.status && filter.status.length > 0) {
    where.push(`status IN (${filter.status.map(() => "?").join(", ")})`);
    params.push(...filter.status);
  }
  const rows = db.prepare(`SELECT * FROM topics WHERE ${where.join(" AND ")} ORDER BY num DESC`).all(...params) as Row[];
  return rows.map(toTopic);
}

export interface NewTopic {
  room_id: number;
  kind: TopicKind;
  title: string;
  author: string;
  owner?: string | null;
  brief?: string;
  due?: string | null;
  severity?: string | null;
  env?: string | null;
  reopened_from?: number | null;
  time: string;
}

/** Новая тема со следующим номером в комнате (общий счёт для всех видов) и начальным статусом своего вида. Автор — участник комнаты. */
export function createTopic(db: DatabaseSync, t: NewTopic): Topic {
  if (!TopicKindSchema.safeParse(t.kind).success) throw new DbError("invalid", `неизвестный вид темы ${String(t.kind).slice(0, 50)}`);
  // Тексты темы — те же пределы и типы, что у правки (TopicPatchSchema): название непустое, ≤ MAX_TOPIC_TITLE.
  const fields = TopicPatchSchema.safeParse({ title: t.title, owner: t.owner, brief: t.brief, due: t.due, severity: t.severity, env: t.env });
  if (!fields.success) throw new DbError("invalid", `тема: ${fields.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  const title = fields.data.title;
  if (title === undefined) throw new DbError("invalid", "тема без названия");
  checkTime(t.time);
  return withTx(db, () => {
    if (!getRoom(db, t.room_id)) throw new DbError("not_found", `комната ${t.room_id} не найдена`);
    const author = requireMember(db, t.room_id, t.author).key;
    if (t.reopened_from !== undefined && t.reopened_from !== null) {
      const src = getTopic(db, t.reopened_from);
      if (!src || src.room_id !== t.room_id) throw new DbError("invalid", `тема ${t.reopened_from} не из комнаты ${t.room_id}`);
    }
    const n = Number((db.prepare("SELECT COALESCE(MAX(num), 0) + 1 AS n FROM topics WHERE room_id = ?").get(t.room_id) as Row).n);
    const r = db
      .prepare(
        `INSERT INTO topics (room_id, num, kind, title, status, author, owner, brief, due, severity, env, reopened_from, created, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.room_id,
        n,
        t.kind,
        title,
        TOPIC_START_STATUS[t.kind],
        author,
        t.owner ?? null,
        t.brief ?? "",
        t.due ?? null,
        t.severity ?? null,
        t.env ?? null,
        t.reopened_from ?? null,
        t.time,
        t.time,
      );
    return getTopic(db, Number(r.lastInsertRowid))!;
  });
}

/** Колонки, которые можно править через updateTopic; имена в SQL берутся только отсюда. */
const TOPIC_PATCH_COLUMNS = [
  "title",
  "owner",
  "brief",
  "due",
  "conclusion",
  "decision_num",
  "plan_id",
  "orchestra_id",
  "severity",
  "env",
] as const satisfies readonly (keyof TopicPatch)[];

/** Ссылка темы на запись проекта (план, оркестр, решение ADR) — только своего проекта; FK у plan_id/orchestra_id нет. */
const TOPIC_PROJECT_REFS = [
  { col: "plan_id", sql: "SELECT project_id FROM plans WHERE id = ?", what: "план" },
  { col: "orchestra_id", sql: "SELECT project_id FROM orchestras WHERE id = ?", what: "оркестр" },
] as const;

/**
 * Правка полей темы (не статуса — статус меняет moveTopic). Патч проверяется TopicPatchSchema до записи:
 * ключ вне списка, неверный тип или длина — DbError("invalid"). plan_id, orchestra_id и decision_num —
 * только записи проекта комнаты темы, иначе invalid. Нет темы — undefined.
 */
export function updateTopic(db: DatabaseSync, id: number, patch: TopicPatch, time: string): Topic | undefined {
  const parsed = TopicPatchSchema.safeParse(patch);
  if (!parsed.success) {
    throw new DbError("invalid", `правка темы: ${parsed.error.issues.map((i) => `${i.path.join(".") || "?"} ${i.message}`).join("; ")}`);
  }
  const p = parsed.data;
  checkTime(time);
  return withTx(db, () => {
    const t = getTopic(db, id);
    if (!t) return undefined;
    const projectId = Number((db.prepare("SELECT project_id FROM rooms WHERE id = ?").get(t.room_id) as Row).project_id);
    for (const ref of TOPIC_PROJECT_REFS) {
      const v = p[ref.col];
      if (v === undefined || v === null) continue;
      const r = db.prepare(ref.sql).get(v) as Row | undefined;
      if (!r || Number(r.project_id) !== projectId) throw new DbError("invalid", `${ref.what} ${v} не из проекта комнаты`);
    }
    if (p.decision_num !== undefined && p.decision_num !== null) {
      if (!db.prepare("SELECT 1 FROM decisions WHERE project_id = ? AND num = ?").get(projectId, p.decision_num)) {
        throw new DbError("invalid", `решения ${p.decision_num} нет в проекте комнаты`);
      }
    }
    const sets: string[] = [];
    const params: Param[] = [];
    for (const col of TOPIC_PATCH_COLUMNS) {
      const v = p[col];
      if (v === undefined) continue;
      sets.push(`${col} = ?`);
      params.push(v);
    }
    if (sets.length > 0) db.prepare(`UPDATE topics SET ${sets.join(", ")}, updated = ? WHERE id = ?`).run(...params, time, id);
    return getTopic(db, id);
  });
}

/**
 * Перевод темы в статус to: проверяет canMove и в одной транзакции меняет статус и пишет в тему
 * системное сообщение «статус: from → to». Неудачная перепроверка обращения (retest → fixing/escalated)
 * увеличивает attempts. Запрещённый переход — DbError("bad_move"), ничего не меняется.
 * actor — ключ вызывающего (знает маршрут или исполнитель), участник комнаты темы, иначе DbError("forbidden");
 * он пишется в author_role системного сообщения уже проверенным.
 */
export function moveTopic(db: DatabaseSync, id: number, to: TopicStatus, actor: string, time: string, reason?: string): Topic {
  checkTime(time);
  return withTx(db, () => {
    const t = getTopic(db, id);
    if (!t) throw new DbError("not_found", `тема ${id} не найдена`);
    const who = requireMember(db, t.room_id, actor).key;
    if (!canMove(t.kind, t.status, to, t.attempts)) {
      throw new DbError("bad_move", `тема ${id}: переход ${t.status} → ${to} не разрешён`);
    }
    const failed = t.kind === "case" && t.status === "retest" && (to === "fixing" || to === "escalated");
    const closed = isFinalStatus(t.kind, to) ? time : null;
    db.prepare("UPDATE topics SET status = ?, attempts = attempts + ?, updated = ?, closed = ? WHERE id = ?").run(
      to,
      failed ? 1 : 0,
      time,
      closed,
      id,
    );
    const why = reason && reason.trim() !== "" ? ` (${reason.trim()})` : "";
    insertMessage(db, { room_id: t.room_id, topic_id: id, author: "system", author_role: who, text: `статус: ${t.status} → ${to}${why}`, kind: "system", time });
    logTopicStatus(db, id, t.status, to, who, time);
    return getTopic(db, id)!;
  });
}

/**
 * «Открыть заново» закрытое обращение: новая тема-обращение с reopened_from и связью reopen.
 * Открыть заново можно один раз: если тема уже переоткрыта, дальше открывают последнюю в цепочке.
 */
export function reopenCase(db: DatabaseSync, id: number, author: string, time: string): Topic {
  return withTx(db, () => {
    const t = getTopic(db, id);
    if (!t) throw new DbError("not_found", `тема ${id} не найдена`);
    if (t.kind !== "case" || t.status !== "closed") throw new DbError("bad_move", `тема ${id}: открыть заново можно только закрытое обращение`);
    const next = db.prepare("SELECT num FROM topics WHERE reopened_from = ? ORDER BY id LIMIT 1").get(id) as Row | undefined;
    if (next) throw new DbError("conflict", `тема ${id} уже открыта заново как BUG-${Number(next.num)}`);
    const fresh = createTopic(db, { room_id: t.room_id, kind: "case", title: t.title, author, severity: t.severity, env: t.env, reopened_from: id, time });
    linkTopics(db, fresh.id, id, "reopen");
    return fresh;
  });
}

/** Связь между темами одной комнаты; тема из другой комнаты или несуществующая — DbError("invalid"), себя с собой — тоже. */
export function linkTopics(db: DatabaseSync, from: number, to: number, kind: TopicLinkKind): void {
  const a = getTopic(db, from);
  const b = getTopic(db, to);
  if (!a || !b || a.room_id !== b.room_id || a.id === b.id) {
    throw new DbError("invalid", `связать можно только разные темы одной комнаты (${from} → ${to})`);
  }
  db.prepare("INSERT INTO topic_links (from_topic, to_topic, kind) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(from, to, kind);
}

/** Связи, где тема с любой стороны; только с темами той же комнаты. */
export function listTopicLinks(db: DatabaseSync, topicId: number): TopicLink[] {
  const rows = db
    .prepare(
      `SELECT l.* FROM topic_links l
       JOIN topics f ON f.id = l.from_topic
       JOIN topics t ON t.id = l.to_topic
       WHERE (l.from_topic = ? OR l.to_topic = ?) AND f.room_id = t.room_id
       ORDER BY l.from_topic, l.to_topic, l.kind`,
    )
    .all(topicId, topicId) as Row[];
  return rows.map((r) => ({ from_topic: Number(r.from_topic), to_topic: Number(r.to_topic), kind: String(r.kind) as TopicLinkKind }));
}

// ── история статусов (SPR-47-SERVER-ROOM_METRICS, миграция 20261203-spr-47-server-room-metrics)

export interface TopicStatusChange {
  topic_id: number;
  from: string;
  to: string;
  at: string;
  who: string;
}

/** История статусов темы по порядку записи. */
export function listTopicStatusLog(db: DatabaseSync, topicId: number): TopicStatusChange[] {
  const rows = db.prepare("SELECT * FROM topic_status_log WHERE topic_id = ? ORDER BY id").all(topicId) as Row[];
  return rows.map((r) => ({ topic_id: Number(r.topic_id), from: String(r.from_status), to: String(r.to_status), at: String(r.at), who: String(r.who) }));
}
