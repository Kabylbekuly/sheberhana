import type { DatabaseSync } from "node:sqlite";
import {
  AuthorKeySchema,
  MAX_MESSAGE_TEXT,
  MAX_TOPIC_TITLE,
  MessageAttachmentsSchema,
  MessageKindSchema,
  MessageSourceSchema,
  ProposalSchema,
  ProposalVoteSchema,
  RoomMessageSchema,
} from "@sheberhana/shared";
import type { MemberKind, MessageAttachment, MessageKind, MessageSource, Proposal, ProposalStatus, ProposalVote, RoomMessage } from "@sheberhana/shared";
import { DbError, withTx } from "./tx.ts";
import { checkTime, getRoom, logTopicStatus, numOrNull, parseAttachments, pickRole, requireMember, strOrNull } from "./room-common.ts";
import type { Param, Row } from "./room-common.ts";

// Сообщения комнаты, предложения, голоса и системные сообщения.

// ── сообщения

function toMessage(r: Row): RoomMessage {
  return RoomMessageSchema.parse({
    id: Number(r.id),
    room_id: Number(r.room_id),
    topic_id: numOrNull(r.topic_id),
    author: String(r.author),
    author_role: strOrNull(r.author_role),
    text: String(r.text),
    kind: String(r.kind),
    reply_to: numOrNull(r.reply_to),
    source: String(r.source),
    external_id: strOrNull(r.external_id),
    run_id: numOrNull(r.run_id),
    attachments: parseAttachments(r.attachments),
    created: String(r.created),
  });
}

/** Сообщение от участника: автора задаёт вызывающий код аргументом actor, не тело запроса. */
export interface MessageInput {
  room_id: number;
  topic_id?: number | null;
  /** Роль подписи: одна из ролей автора в комнате; не задана — первая его роль. */
  author_role?: string | null;
  text: string;
  kind?: MessageKind;
  reply_to?: number | null;
  source?: MessageSource;
  external_id?: string | null;
  run_id?: number | null;
  attachments?: MessageAttachment[];
  time: string;
}

export interface NewMessage extends MessageInput {
  author: string;
}

/**
 * Сообщение участника в комнату. actor — ключ вызывающего, который знает вызывающий код (сессия маршрута,
 * исполнитель), а не тело запроса: поле author во входе игнорируется. actor — участник комнаты
 * (owner, agent:<id> из room_members, человек по имени), иначе DbError("forbidden"); author_role — только его роль.
 * От имени system и с видом system пишет только сервис (moveTopic).
 * Тема и сообщение-ответ — из той же комнаты, прогон — того же проекта (FK проверяет только существование);
 * время, текст и вложения проверяются до записи. Отказ — DbError, ничего не пишется.
 */
export function addMessage(db: DatabaseSync, actor: string, m: MessageInput): RoomMessage {
  if (m.kind === "system") throw new DbError("invalid", "системные сообщения пишет только сервис");
  return withTx(db, () => {
    if (!getRoom(db, m.room_id)) throw new DbError("not_found", `комната ${m.room_id} не найдена`);
    const member = requireMember(db, m.room_id, actor);
    return insertMessage(db, { ...m, author: member.key, author_role: pickRole(member, m.author_role) });
  });
}

/** Запись сообщения без проверки автора (её делает addMessage; system пишет сервис). */
export function insertMessage(db: DatabaseSync, m: NewMessage): RoomMessage {
  const author = AuthorKeySchema.safeParse(m.author);
  if (!author.success) throw new DbError("invalid", "пустой автор сообщения");
  if (m.kind !== undefined && !MessageKindSchema.safeParse(m.kind).success) throw new DbError("invalid", `неизвестный вид сообщения ${String(m.kind).slice(0, 50)}`);
  if (m.source !== undefined && !MessageSourceSchema.safeParse(m.source).success) throw new DbError("invalid", `неизвестный источник ${String(m.source).slice(0, 50)}`);
  if (m.author_role !== undefined && m.author_role !== null && (typeof m.author_role !== "string" || m.author_role.length > 100)) {
    throw new DbError("invalid", "подпись автора длиннее 100 символов");
  }
  if (typeof m.text !== "string" || m.text.length > MAX_MESSAGE_TEXT) throw new DbError("invalid", `текст сообщения длиннее ${MAX_MESSAGE_TEXT} символов`);
  checkTime(m.time);
  const attachments = MessageAttachmentsSchema.safeParse(m.attachments ?? []);
  if (!attachments.success) throw new DbError("invalid", `вложения: ${attachments.error.issues.map((i) => i.message).join("; ")}`);
  return withTx(db, () => {
    const room = getRoom(db, m.room_id);
    if (!room) throw new DbError("not_found", `комната ${m.room_id} не найдена`);
    const topicId = m.topic_id ?? null;
    if (topicId !== null) {
      const t = db.prepare("SELECT room_id FROM topics WHERE id = ?").get(topicId) as Row | undefined;
      if (!t || Number(t.room_id) !== room.id) throw new DbError("invalid", `тема ${topicId} не из комнаты ${room.id}`);
    }
    const replyTo = m.reply_to ?? null;
    if (replyTo !== null) {
      const p = db.prepare("SELECT room_id FROM room_messages WHERE id = ?").get(replyTo) as Row | undefined;
      if (!p || Number(p.room_id) !== room.id) throw new DbError("invalid", `сообщение ${replyTo} не из комнаты ${room.id}`);
    }
    const runId = m.run_id ?? null;
    if (runId !== null) {
      const run = db.prepare("SELECT project_id FROM runs WHERE id = ?").get(runId) as Row | undefined;
      if (!run || Number(run.project_id) !== room.project_id) throw new DbError("invalid", `прогон ${runId} не из проекта комнаты`);
    }
    const r = db
      .prepare(
        `INSERT INTO room_messages (room_id, topic_id, author, author_role, text, kind, reply_to, source, external_id, run_id, attachments, created)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        room.id,
        topicId,
        author.data,
        m.author_role ?? null,
        m.text,
        m.kind ?? "message",
        replyTo,
        m.source ?? "site",
        m.external_id ?? null,
        runId,
        JSON.stringify(attachments.data),
        m.time,
      );
    return toMessage(db.prepare("SELECT * FROM room_messages WHERE id = ?").get(Number(r.lastInsertRowid)) as Row);
  });
}

export interface MessageQuery {
  /** Тема; null — общий чат комнаты (сообщения без темы). */
  topic_id: number | null;
  /** Курсор: только сообщения с id меньше этого. */
  before?: number;
  limit?: number;
}

/** Последние limit сообщений темы (или общего чата) до курсора, по порядку от старых к новым. */
export function listMessages(db: DatabaseSync, roomId: number, q: MessageQuery): RoomMessage[] {
  const where = ["room_id = ?", q.topic_id === null ? "topic_id IS NULL" : "topic_id = ?"];
  const params: Param[] = [roomId];
  if (q.topic_id !== null) params.push(q.topic_id);
  if (q.before !== undefined) {
    where.push("id < ?");
    params.push(q.before);
  }
  const limit = Math.max(1, Math.min(q.limit ?? 50, 500));
  const rows = db.prepare(`SELECT * FROM room_messages WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`).all(...params, limit) as Row[];
  return rows.reverse().map(toMessage);
}

// ── предложения и голоса

function toProposal(r: Row): Proposal {
  return ProposalSchema.parse({
    id: Number(r.id),
    topic_id: Number(r.topic_id),
    num: Number(r.num),
    author: String(r.author),
    title: String(r.title),
    body: String(r.body),
    pros: String(r.pros),
    cons: String(r.cons),
    status: String(r.status),
    merged_into: numOrNull(r.merged_into),
    reason: strOrNull(r.reason),
    created: String(r.created),
  });
}

export function getProposal(db: DatabaseSync, id: number): Proposal | undefined {
  const r = db.prepare("SELECT * FROM proposals WHERE id = ?").get(id) as Row | undefined;
  return r ? toProposal(r) : undefined;
}

export function listProposals(db: DatabaseSync, topicId: number): Proposal[] {
  return (db.prepare("SELECT * FROM proposals WHERE topic_id = ? ORDER BY num").all(topicId) as Row[]).map(toProposal);
}

export interface NewProposal {
  topic_id: number;
  author: string;
  title: string;
  body?: string;
  pros?: string;
  cons?: string;
  time: string;
}

/** Новое предложение со следующим номером в теме (П-N). Нет темы — not_found; автор — участник комнаты темы, иначе forbidden. */
export function addProposal(db: DatabaseSync, p: NewProposal): Proposal {
  if (typeof p.title !== "string" || p.title.trim() === "" || p.title.length > MAX_TOPIC_TITLE) {
    throw new DbError("invalid", `название предложения — непустая строка до ${MAX_TOPIC_TITLE} символов`);
  }
  for (const col of ["body", "pros", "cons"] as const) {
    const v = p[col];
    if (v !== undefined && (typeof v !== "string" || v.length > MAX_MESSAGE_TEXT)) throw new DbError("invalid", `${col} предложения — строка до ${MAX_MESSAGE_TEXT} символов`);
  }
  checkTime(p.time);
  return withTx(db, () => {
    const topic = db.prepare("SELECT room_id FROM topics WHERE id = ?").get(p.topic_id) as Row | undefined;
    if (!topic) throw new DbError("not_found", `тема ${p.topic_id} не найдена`);
    const author = requireMember(db, Number(topic.room_id), p.author).key;
    const n = Number((db.prepare("SELECT COALESCE(MAX(num), 0) + 1 AS n FROM proposals WHERE topic_id = ?").get(p.topic_id) as Row).n);
    const r = db
      .prepare("INSERT INTO proposals (topic_id, num, author, title, body, pros, cons, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(p.topic_id, n, author, p.title, p.body ?? "", p.pros ?? "", p.cons ?? "", p.time);
    return getProposal(db, Number(r.lastInsertRowid))!;
  });
}

/** Статус предложения: merged — с merged_into, rejected — с причиной. */
export function setProposalStatus(
  db: DatabaseSync,
  id: number,
  status: ProposalStatus,
  opts: { merged_into?: number | null; reason?: string | null } = {},
): Proposal | undefined {
  if (status === "merged" && !opts.merged_into) throw new DbError("invalid", "объединённое предложение без merged_into");
  if (status === "rejected" && !(opts.reason ?? "").trim()) throw new DbError("invalid", "отклонённое предложение без причины");
  if (opts.reason !== undefined && opts.reason !== null && (typeof opts.reason !== "string" || opts.reason.length > MAX_MESSAGE_TEXT)) {
    throw new DbError("invalid", `причина — строка до ${MAX_MESSAGE_TEXT} символов`);
  }
  // Проверка цикла и запись — одной транзакцией: между ними цепочку merged_into никто не поменяет.
  return withTx(db, () => {
    const self = getProposal(db, id);
    if (!self) return undefined;
    if (status === "merged") {
      const target = getProposal(db, opts.merged_into!);
      if (!target || target.topic_id !== self.topic_id || target.id === self.id) {
        throw new DbError("invalid", `предложение ${id} можно объединить только с другим предложением той же темы`);
      }
      // Цель не должна вести обратно к самому предложению по цепочке merged_into (B → A, затем A → B).
      const seen = new Set<number>([target.id]);
      for (let next = target.merged_into; next !== null; ) {
        if (next === self.id) throw new DbError("invalid", `предложение ${id}: объединение в ${target.id} даёт цикл`);
        if (seen.has(next)) break;
        seen.add(next);
        next = getProposal(db, next)?.merged_into ?? null;
      }
    }
    db.prepare("UPDATE proposals SET status = ?, merged_into = ?, reason = ? WHERE id = ?").run(
      status,
      status === "merged" ? opts.merged_into! : null,
      opts.reason?.trim() || null,
      id,
    );
    return getProposal(db, id);
  });
}

/** Голос из запроса: только предложение, значение и причина. Кто голосует и его вид — не из входа. */
export type VoteInput = Pick<ProposalVote, "proposal_id" | "value" | "reason">;

/**
 * Голос участника за предложение; повторный голос того же участника заменяет прежний.
 * actor — ключ вызывающего, который знает вызывающий код (сессия маршрута, исполнитель), а не тело запроса:
 * поля voter и voter_kind во входе игнорируются, вид берётся из записи участника.
 * −1 без причины — DbError("invalid"); actor не участник комнаты предложения — DbError("forbidden").
 */
export function vote(db: DatabaseSync, actor: string, v: VoteInput): ProposalVote {
  const parsed = ProposalVoteSchema.safeParse({ proposal_id: v.proposal_id, value: v.value, reason: v.reason, voter: actor, voter_kind: "human" });
  if (!parsed.success) throw new DbError("invalid", parsed.error.issues.map((i) => i.message).join("; "));
  const { proposal_id, value } = parsed.data;
  const reason = parsed.data.reason?.trim() || null;
  if (reason !== null && reason.length > MAX_MESSAGE_TEXT) throw new DbError("invalid", `причина голоса длиннее ${MAX_MESSAGE_TEXT} символов`);
  return withTx(db, () => {
    const p = db
      .prepare("SELECT t.room_id FROM proposals p JOIN topics t ON t.id = p.topic_id WHERE p.id = ?")
      .get(proposal_id) as Row | undefined;
    if (!p) throw new DbError("not_found", `предложение ${proposal_id} не найдено`);
    const { key: voter, kind } = requireMember(db, Number(p.room_id), actor);
    db.prepare(
      `INSERT INTO proposal_votes (proposal_id, voter, value, reason, voter_kind) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (proposal_id, voter) DO UPDATE SET value = excluded.value, reason = excluded.reason, voter_kind = excluded.voter_kind`,
    ).run(proposal_id, voter, value, reason, kind);
    return { proposal_id, voter, value, reason, voter_kind: kind };
  });
}

export function listVotes(db: DatabaseSync, proposalId: number): ProposalVote[] {
  const rows = db.prepare("SELECT * FROM proposal_votes WHERE proposal_id = ? ORDER BY voter").all(proposalId) as Row[];
  return rows.map((r) => ({
    proposal_id: Number(r.proposal_id),
    voter: String(r.voter),
    value: Number(r.value) === 1 ? 1 : -1,
    reason: strOrNull(r.reason),
    voter_kind: String(r.voter_kind) as MemberKind,
  }));
}

/** Текст системного сообщения о переходе: «статус: from → to» или «статус: from → to (причина)». */
const STATUS_TEXT = /^статус: ([a-z_]+) → ([a-z_]+)(?: \(|$)/;

/**
 * Системное сообщение сервиса в комнату или тему (отказ действия агента, потолок расхода, пауза роли):
 * автор — system, вид — system. author_role — подпись, к чему относится (роль или ключ участника).
 * Те же проверки темы, ответа, прогона и длины, что у addMessage.
 */
export function addSystemMessage(
  db: DatabaseSync,
  m: Omit<MessageInput, "kind" | "source" | "external_id" | "attachments">,
): RoomMessage {
  return withTx(db, () => {
    const msg = insertMessage(db, { ...m, author: "system", kind: "system" });
    // переход, который делает сам сервис (rooms/case.ts serviceMove), — тоже в историю статусов
    const st = msg.topic_id === null ? null : STATUS_TEXT.exec(msg.text);
    if (st) logTopicStatus(db, msg.topic_id!, st[1]!, st[2]!, msg.author_role ?? "system", msg.created);
    return msg;
  });
}
