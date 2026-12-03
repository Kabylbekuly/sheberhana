import type { DatabaseSync } from "node:sqlite";
import { MAX_MESSAGE_TEXT, MAX_TOPIC_TITLE, topicCode } from "@sheberhana/shared";
import type { RoomMessage, Topic, TopicKind } from "@sheberhana/shared";
import { addMessage, createTopic, getTopic, listTopics } from "../db/rooms.ts";
import type { RoomChannel } from "../db/rooms-telegram.ts";
import { DbError, withTx } from "../db/tx.ts";
import { isFinalStatus } from "./status.ts";
import { mapTelegramMessage, topicTelegram } from "./telegram-bridge-db.ts";
import { escapeHtml, scrubOutgoing } from "./telegram-format.ts";
import type { ScrubOptions } from "./telegram-format.ts";

// Команды в связанной группе: /баг <текст>, /обсудить <тема>, /вопрос <текст> — открыть тему, как POST …/room/topics,
// автор — участник, написавший команду; /темы — открытые темы со ссылками на темы форума (заголовки).
// Текст команды — данные: из него берутся только название и описание темы.
// Текст команды — первое сообщение темы (source telegram, external_id команды): повторная доставка не откроет вторую тему.

const OPEN_RE = /^\/(баг|обсудить|вопрос)(?:@\w+)?(?:\s+([\s\S]*))?$/iu;
const LIST_RE = /^\/темы(?:@\w+)?\s*$/iu;
const KINDS: Record<string, TopicKind> = { баг: "case", обсудить: "discussion", вопрос: "question" };
const USAGE: Record<string, string> = {
  баг: "/баг <что не работает>",
  обсудить: "/обсудить <тема обсуждения>",
  вопрос: "/вопрос <вопрос>",
};
/** Сколько тем показывает /темы. */
const LIST_MAX = 30;

export interface GroupCommandContext {
  db: DatabaseSync;
  channel: RoomChannel;
  /** Ключ участника, написавшего команду (owner или имя человека в комнате). */
  actor: string;
  /** external_id сообщения-команды (`<chat>:<message>`) и его id в Telegram. */
  external: string;
  tg_message_id: number;
  time: string;
  scrub: ScrubOptions;
  emitTopic(t: Topic): void;
  emitMessage(m: RoomMessage): void;
  /** Ответ в группу (HTML); функция — текст собирается при отправке. */
  reply(html: string | (() => string)): void;
  log(msg: string): void;
}

/** Ссылка на тему форума или заголовок темы в супергруппе; у обычной группы ссылок нет. */
export function topicLink(chatId: number, thread: number): string | null {
  const s = String(chatId);
  return s.startsWith("-100") ? `https://t.me/c/${s.slice(4)}/${thread}` : null;
}

function linked(db: DatabaseSync, chatId: number, t: Topic, scrub: ScrubOptions): string {
  const name = escapeHtml(`${topicCode(t)} · ${scrubOutgoing(t.title, scrub)}`);
  const map = topicTelegram(db, t.id);
  const url = map && map.chat_id === chatId ? topicLink(chatId, map.thread) : null;
  return url ? `<a href="${escapeHtml(url)}">${name}</a>` : name;
}

/** Команда группы: выполнена — true (сообщение в чат не пишется), не команда — false. */
export function runGroupCommand(ctx: GroupCommandContext, text: string): boolean {
  const { db, channel } = ctx;
  const chatId = channel.chat_id!;
  if (LIST_RE.test(text)) {
    const open = listTopics(db, channel.room_id).filter((t) => !isFinalStatus(t.kind, t.status));
    ctx.reply(() => {
      if (open.length === 0) return "Открытых тем нет. Открыть: /баг, /обсудить, /вопрос.";
      const lines = open.slice(-LIST_MAX).map((t) => `• ${linked(db, chatId, t, ctx.scrub)} — <i>${escapeHtml(t.status)}</i>`);
      const more = open.length > LIST_MAX ? `\n…и ещё ${open.length - LIST_MAX}` : "";
      return `<b>Открытые темы</b>\n${lines.join("\n")}${more}`;
    });
    return true;
  }
  const m = OPEN_RE.exec(text);
  if (!m) return false;
  const cmd = m[1]!.toLowerCase();
  const body = (m[2] ?? "").trim().slice(0, MAX_MESSAGE_TEXT);
  if (body === "") {
    ctx.reply(escapeHtml(`Нужен текст: ${USAGE[cmd]}`));
    return true;
  }
  const [head = "", ...rest] = body.split("\n");
  let title = head.trim().replace(/\s+/g, " ");
  if (title.length > MAX_TOPIC_TITLE) title = `${title.slice(0, MAX_TOPIC_TITLE - 1)}…`;
  const brief = title === head.trim() && rest.join("\n").trim() === "" ? "" : body;
  let topic: Topic;
  let first: RoomMessage;
  try {
    ({ topic, first } = withTx(db, () => {
      const t = createTopic(db, { room_id: channel.room_id, kind: KINDS[cmd]!, title, author: ctx.actor, brief, time: ctx.time });
      const m = addMessage(db, ctx.actor, { room_id: channel.room_id, topic_id: t.id, text: body, source: "telegram", external_id: ctx.external, time: ctx.time });
      mapTelegramMessage(db, { chat_id: chatId, tg_message_id: ctx.tg_message_id, room_id: channel.room_id, message_id: m.id });
      return { topic: t, first: m };
    }));
  } catch (err) {
    ctx.log(`тема не открыта: ${err instanceof Error ? err.message : String(err)}`);
    ctx.reply(escapeHtml(`Тему открыть не удалось: ${err instanceof DbError ? err.message : "ошибка сервиса"}`));
    return true;
  }
  // событие темы: мост создаст тему форума, диспетчер позовёт агента (новое обращение → аналитик)
  ctx.emitTopic(topic);
  ctx.emitMessage(first);
  ctx.reply(() => `Открыта тема ${linked(db, chatId, getTopic(db, topic.id) ?? topic, ctx.scrub)}`);
  return true;
}
