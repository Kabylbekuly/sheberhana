import type { DatabaseSync } from "node:sqlite";
import { MAX_MESSAGE_TEXT, ROOM_ROLE_TITLES, parseMentions, topicCode } from "@sheberhana/shared";
import type { MemberRole, RoomMessage, Topic } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { addMessage, getRoom, getTopic } from "../db/rooms.ts";
import { getRoomTelegram, roomMemberByTelegram } from "../db/rooms-telegram.ts";
import type { RoomChannel } from "../db/rooms-telegram.ts";
import { DbError } from "../db/tx.ts";
import type { TgMessage, TgUser } from "../notify/telegram.ts";
import { scrubToken } from "../notify/telegram.ts";
import { isFinalStatus } from "./status.ts";
import {
  editRoomMessage,
  mapTelegramMessage,
  messageByExternal,
  messageByTelegram,
  setTopicTelegram,
  setTopicTelegramClosed,
  topicByTelegram,
  topicTelegram,
  telegramIdOf,
} from "./telegram-bridge-db.ts";
import { runGroupCommand } from "./telegram-bridge-commands.ts";
import { agentSignature, escapeHtml, renderChunks, renderSystem, scrubOutgoing, topicName } from "./telegram-format.ts";
import type { ScrubOptions } from "./telegram-format.ts";
import type { RoomTelegramApi } from "./telegram-link.ts";
import { createTelegramOutbox } from "./telegram-outbox.ts";
import { appendMessageAttachments, topicSeg } from "./attachments.ts";
import { fileBody } from "./telegram-media.ts";
import type { TelegramMedia } from "./telegram-media.ts";
import type { TelegramOutbox } from "./telegram-outbox.ts";

// Мост группы Telegram и чата проекта (docs/TEAM-CHAT.md, «Telegram и другие каналы», этап 3).
// Из группы: сообщение известного участника → room_messages (source telegram, external_id <chat>:<message>, без дублей),
//   тема форума ↔ тема sheberhana, General ↔ общий чат; в группе без тем — ответ на заголовок или сообщение темы → в тему.
//   Команды /баг /обсудить /вопрос /темы — rooms/telegram-bridge-commands.ts. Правка в Telegram — правка в чате.
// В группу: room.message с сайта, от агентов и системные (кроме пришедших из Telegram) → в тему форума с подписью;
//   room.topic: новая тема → createForumTopic (или сообщение-заголовок), закрыта → closeForumTopic, открыта → reopen.
// Текст из группы — данные: ничего не исполняется, ссылки не открываются. Всё исходящее проходит scrubOutgoing.

export interface TelegramBridgeDeps {
  db: DatabaseSync;
  bus: EventBus;
  api: RoomTelegramApi;
  /** Очередь отправки; нет — своя с настройками по умолчанию. */
  outbox?: TelegramOutbox;
  now?: () => Date;
  log?: (msg: string) => void;
  /** Что вырезать из исходящего текста: токен сервиса, домашняя папка. */
  scrub?: () => ScrubOptions;
  /** Файлы из группы и в группу (rooms/telegram-media.ts); нет — сообщения только с текстом. */
  media?: TelegramMedia;
}

export interface TelegramBridge {
  /** Сообщение известного участника в связанной группе (router.onMessage). */
  onMessage(room: RoomChannel, from: TgUser, msg: TgMessage): Promise<void>;
  /** Правка сообщения в связанной группе (router.onEdited). */
  onEdited(room: RoomChannel, from: TgUser, msg: TgMessage): Promise<void>;
  outbox: TelegramOutbox;
  dispose(): void;
}

/** Пометка правки в тексте сообщения чата. */
export const EDITED_MARK = "(изменено)";
const OWNER_TITLE = "Владелец";
const RECENT_MAX = 500;

type Row = Record<string, unknown>;

export function createTelegramBridge(deps: TelegramBridgeDeps): TelegramBridge {
  const { db, bus, api } = deps;
  const now = deps.now ?? (() => new Date());
  const log = (m: string) => deps.log?.(scrubToken(`telegram/мост: ${m}`));
  const scrubOpts = () => deps.scrub?.() ?? {};
  const outbox = deps.outbox ?? createTelegramOutbox({ api, log: (m) => log(m) });
  /** Темы, для которых уже ждёт createForumTopic / заголовок: ключ topic:chat. */
  const creating = new Set<string>();
  /** Недавние команды без записи в чат (/темы, отказы): повторная доставка не отвечает второй раз. */
  const recent = new Set<string>();
  const remember = (key: string) => {
    recent.add(key);
    if (recent.size > RECENT_MAX) recent.delete(recent.values().next().value!);
  };

  // ── из группы в чат

  /** Ключ участника чата: владелец — owner, человек из Telegram — его имя в комнате. */
  function actorOf(roomId: number, from: TgUser): string | undefined {
    if (api.identity().owner_user_id === from.id) return "owner";
    return roomMemberByTelegram(db, roomId, from.id)?.name;
  }

  /** Тема sheberhana для сообщения группы; null — общий чат. */
  function topicFor(ch: RoomChannel, msg: TgMessage): number | null {
    const chat = ch.chat_id!;
    const forum = ch.is_forum || msg.chat?.is_forum === true;
    if (forum) {
      if (!msg.is_topic_message || msg.message_thread_id === undefined) return null;
      return topicByTelegram(db, ch.room_id, chat, msg.message_thread_id) ?? null;
    }
    const replyId = msg.reply_to_message?.message_id;
    if (replyId === undefined) return null;
    const header = topicByTelegram(db, ch.room_id, chat, replyId);
    if (header !== undefined) return header;
    return messageByTelegram(db, chat, replyId)?.topic_id ?? null;
  }

  function emitMessage(m: RoomMessage): void {
    const room = getRoom(db, m.room_id);
    if (!room) return;
    const topicNum = m.topic_id === null ? null : (getTopic(db, m.topic_id)?.num ?? null);
    bus.emit({ type: "room.message", project_id: room.project_id, room_id: room.id, topic_num: topicNum, message: { ...m, mentions: parseMentions(m.text) } });
  }

  function emitTopic(t: Topic): void {
    const room = getRoom(db, t.room_id);
    if (room) bus.emit({ type: "room.topic", project_id: room.project_id, room_id: room.id, topic: { ...t, code: topicCode(t) } });
  }

  async function onMessage(ch: RoomChannel, from: TgUser, msg: TgMessage): Promise<void> {
    if (ch.chat_id === null || !msg.chat) return;
    let text = (msg.text ?? msg.caption ?? "").trim();
    const media = deps.media?.has(msg) ? deps.media : undefined;
    if (text === "" && !media) return;
    const actor = actorOf(ch.room_id, from);
    if (!actor) return;
    const external = `${ch.chat_id}:${msg.message_id}`;
    // повторная доставка того же сообщения — уже записано
    if (messageByExternal(db, ch.room_id, external) || recent.has(external)) return;
    const reply = (html: string | (() => string)) =>
      outbox.enqueue({
        chat_id: ch.chat_id!,
        method: "sendMessage",
        what: "ответ на команду",
        body: () => ({
          chat_id: ch.chat_id,
          text: typeof html === "function" ? html() : html,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          ...(msg.is_topic_message && msg.message_thread_id !== undefined ? { message_thread_id: msg.message_thread_id } : {}),
          reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
        }),
      });
    const handled = runGroupCommand(
      { db, channel: ch, actor, external, tg_message_id: msg.message_id, time: nowSecond(now()), scrub: scrubOpts(), emitTopic, emitMessage, reply, log },
      text,
    );
    if (handled) {
      remember(external);
      // /баг с подписью к скриншоту: файл — вложение первого сообщения новой темы
      const first = media ? messageByExternal(db, ch.room_id, external) : undefined;
      if (media && first) await attachToCommand(ch, media, msg, first.id, reply);
      return;
    }
    const topicId = topicFor(ch, msg);
    let attachments: RoomMessage["attachments"] = [];
    if (media) {
      // скачивание идёт не сразу: повторная доставка в это время не пишет второе сообщение
      remember(external);
      const topicNum = topicId === null ? null : (getTopic(db, topicId)?.num ?? null);
      const got = await media.ingest({ project_id: getRoom(db, ch.room_id)!.project_id, room_id: ch.room_id, seg: topicSeg(topicNum) }, msg, text);
      text = got.text;
      attachments = got.attachments;
      if (got.notice) reply(escapeHtml(got.notice));
    }
    const replyTo = msg.reply_to_message ? (messageByTelegram(db, ch.chat_id, msg.reply_to_message.message_id)?.id ?? null) : null;
    let m: RoomMessage;
    try {
      m = addMessage(db, actor, {
        room_id: ch.room_id,
        topic_id: topicId,
        text: text.length > MAX_MESSAGE_TEXT ? text.slice(0, MAX_MESSAGE_TEXT) : text,
        reply_to: replyTo,
        source: "telegram",
        external_id: external,
        attachments,
        time: nowSecond(now()),
      });
    } catch (err) {
      log(`сообщение ${msg.message_id} не записано: ${err instanceof DbError ? err.message : String(err)}`);
      return;
    }
    mapTelegramMessage(db, { chat_id: ch.chat_id, tg_message_id: msg.message_id, room_id: ch.room_id, message_id: m.id });
    emitMessage(m);
  }

  async function attachToCommand(ch: RoomChannel, media: TelegramMedia, msg: TgMessage, messageId: number, reply: (html: string) => void): Promise<void> {
    const row = db.prepare("SELECT topic_id FROM room_messages WHERE id = ?").get(messageId) as Row | undefined;
    const topicNum = row?.topic_id == null ? null : (getTopic(db, Number(row.topic_id))?.num ?? null);
    const got = await media.ingest({ project_id: getRoom(db, ch.room_id)!.project_id, room_id: ch.room_id, seg: topicSeg(topicNum) }, msg, "");
    appendMessageAttachments(db, messageId, got.attachments);
    if (got.notice) reply(escapeHtml(got.notice));
  }

  async function onEdited(ch: RoomChannel, from: TgUser, msg: TgMessage): Promise<void> {
    if (ch.chat_id === null) return;
    const text = (msg.text ?? msg.caption ?? "").trim();
    const found = messageByExternal(db, ch.room_id, `${ch.chat_id}:${msg.message_id}`);
    // правка чужого сообщения невозможна в Telegram, но автор проверяется и здесь
    if (!found || text === "" || found.author !== actorOf(ch.room_id, from)) return;
    const body = text.length > MAX_MESSAGE_TEXT - 20 ? text.slice(0, MAX_MESSAGE_TEXT - 20) : text;
    editRoomMessage(db, found.id, `${body}\n\n${EDITED_MARK}`, nowSecond(now()));
  }

  // ── из чата в группу

  const linked = (roomId: number): (RoomChannel & { chat_id: number }) | undefined => {
    const ch = getRoomTelegram(db, roomId);
    return ch && ch.chat_id !== null ? (ch as RoomChannel & { chat_id: number }) : undefined;
  };

  /** Заголовок темы в группе без тем форума; закрытая — с пометкой. */
  function headerHtml(t: Topic, closed: boolean): string {
    const name = escapeHtml(topicName(topicCode(t), t.title, scrubOpts()));
    return closed
      ? `✓ <s>${name}</s>\n<i>Тема закрыта (${escapeHtml(t.status)}).</i>`
      : `📌 <b>${name}</b>\n<i>Отвечайте на это сообщение — ответ попадёт в тему.</i>`;
  }

  /** Вывести тему в группу: тема форума или сообщение-заголовок; уже выведена или выводится — ничего. */
  function ensureTopic(ch: RoomChannel & { chat_id: number }, t: Topic): void {
    const map = topicTelegram(db, t.id);
    const key = `${t.id}:${ch.chat_id}`;
    if ((map && map.chat_id === ch.chat_id) || creating.has(key)) return;
    creating.add(key);
    const done = () => creating.delete(key);
    if (ch.is_forum) {
      outbox.enqueue({
        chat_id: ch.chat_id,
        method: "createForumTopic",
        what: `тема ${topicCode(t)}`,
        body: () => ({ chat_id: ch.chat_id, name: topicName(topicCode(t), t.title, scrubOpts()) }),
        onSent: (r) => {
          done();
          const thread = Number((r as { message_thread_id?: unknown } | null)?.message_thread_id);
          if (Number.isSafeInteger(thread)) setTopicTelegram(db, t.id, ch.chat_id, thread);
        },
        onFailed: done,
      });
      if (t.brief.trim() !== "") sendText(ch, t.id, null, "", t.brief, "описание темы");
    } else {
      outbox.enqueue({
        chat_id: ch.chat_id,
        method: "sendMessage",
        what: `заголовок ${topicCode(t)}`,
        body: () => ({ chat_id: ch.chat_id, text: headerHtml(t, false), parse_mode: "HTML", link_preview_options: { is_disabled: true } }),
        onSent: (r) => {
          done();
          const id = Number((r as { message_id?: unknown } | null)?.message_id);
          if (Number.isSafeInteger(id)) setTopicTelegram(db, t.id, ch.chat_id, id);
        },
        onFailed: done,
      });
      if (t.brief.trim() !== "") sendText(ch, t.id, null, "", t.brief, "описание темы");
    }
    if (isFinalStatus(t.kind, t.status)) setClosed(ch, t, true);
  }

  /** Закрыть / открыть тему в группе. Тело собирается при отправке: тема к этому времени уже создана. */
  function setClosed(ch: RoomChannel & { chat_id: number }, t: Topic, closed: boolean): void {
    setTopicTelegramClosed(db, t.id, closed);
    outbox.enqueue({
      chat_id: ch.chat_id,
      method: ch.is_forum ? (closed ? "closeForumTopic" : "reopenForumTopic") : "editMessageText",
      what: `${closed ? "закрыть" : "открыть"} ${topicCode(t)}`,
      body: () => {
        const map = topicTelegram(db, t.id);
        if (!map || map.chat_id !== ch.chat_id) return null;
        if (ch.is_forum) return { chat_id: ch.chat_id, message_thread_id: map.thread };
        const fresh = getTopic(db, t.id) ?? t;
        return { chat_id: ch.chat_id, message_id: map.thread, text: headerHtml(fresh, closed), parse_mode: "HTML" };
      },
    });
  }

  function onTopic(roomId: number, t: Topic): void {
    const ch = linked(roomId);
    if (!ch) return;
    const map = topicTelegram(db, t.id);
    if (!map || map.chat_id !== ch.chat_id) {
      ensureTopic(ch, t);
      return;
    }
    const final = isFinalStatus(t.kind, t.status);
    if (final !== map.closed) setClosed(ch, t, final);
  }

  /**
   * Сообщение в группу: куски по пределу Telegram, первый — с подписью и ответом (reply) на исходное.
   * Куда — решается при отправке: тема форума (message_thread_id), в группе без тем — ответ на заголовок темы.
   */
  function sendText(
    ch: RoomChannel & { chat_id: number },
    topicId: number | null,
    message: RoomMessage | null,
    header: string,
    markdown: string,
    what: string,
    system = false,
  ): void {
    const chunks = system ? [renderSystem(markdown, scrubOpts())] : renderChunks(header, markdown, scrubOpts());
    chunks.forEach((html, i) => {
      outbox.enqueue({
        chat_id: ch.chat_id,
        method: "sendMessage",
        what,
        body: () => {
          const map = topicId === null ? undefined : topicTelegram(db, topicId);
          const here = map && map.chat_id === ch.chat_id ? map : undefined;
          const replyTo = i === 0 && message?.reply_to ? telegramIdOf(db, ch.chat_id, message.reply_to) : undefined;
          let text = html;
          // тема так и не появилась в группе (сбой createForumTopic) — сообщение в общую, с кодом темы
          if (topicId !== null && !here && i === 0) {
            const t = getTopic(db, topicId);
            if (t) text = `[${topicCode(t)}] ${html}`;
          }
          const target =
            replyTo !== undefined
              ? { message_id: replyTo, allow_sending_without_reply: true }
              : here && !ch.is_forum
                ? { message_id: here.thread, allow_sending_without_reply: true }
                : undefined;
          return {
            chat_id: ch.chat_id,
            text,
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
            ...(here && ch.is_forum ? { message_thread_id: here.thread } : {}),
            ...(target ? { reply_parameters: target } : {}),
          };
        },
        onSent: (r) => {
          const id = Number((r as { message_id?: unknown } | null)?.message_id);
          if (message && Number.isSafeInteger(id)) mapTelegramMessage(db, { chat_id: ch.chat_id, tg_message_id: id, room_id: message.room_id, message_id: message.id });
        },
      });
    });
  }

  /** Подпись автора: человек — «Имя:», агент — «🤖 Аналитик · Sonnet:». */
  function signature(m: RoomMessage): string {
    const agent = /^agent:(\d+)$/.exec(m.author);
    if (agent) {
      const a = db.prepare("SELECT name, model FROM agents WHERE id = ?").get(Number(agent[1])) as Row | undefined;
      const role = m.author_role && m.author_role in ROOM_ROLE_TITLES ? ROOM_ROLE_TITLES[m.author_role as MemberRole] : (m.author_role ?? "");
      const sig = agentSignature(role, a?.model == null ? null : String(a.model), a ? String(a.name) : "");
      return `🤖 <b>${escapeHtml(scrubOutgoing(sig, scrubOpts()))}:</b>`;
    }
    const name = m.author === "owner" ? OWNER_TITLE : m.author;
    return `<b>${escapeHtml(scrubOutgoing(name, scrubOpts()))}:</b>`;
  }

  function onRoomMessage(roomId: number, m: RoomMessage): void {
    if (m.source === "telegram") return;
    const ch = linked(roomId);
    if (!ch) return;
    if (m.topic_id !== null) {
      const t = getTopic(db, m.topic_id);
      if (t) ensureTopic(ch, t);
    }
    const system = m.kind === "system" || m.author === "system";
    sendText(ch, m.topic_id, m, system ? "" : signature(m), m.text, `сообщение ${m.id}`, system);
    if (deps.media && m.attachments.length > 0) sendFiles(ch, m, deps.media);
  }

  /** Вложения-файлы сообщения чата → sendPhoto / sendDocument в ту же тему форума (или ответом на заголовок). */
  function sendFiles(ch: RoomChannel & { chat_id: number }, m: RoomMessage, media: TelegramMedia): void {
    const room = getRoom(db, m.room_id);
    if (!room) return;
    for (const f of media.outgoing(room.project_id, room.id, m.attachments)) {
      outbox.enqueue({
        chat_id: ch.chat_id,
        method: f.method,
        what: `файл сообщения ${m.id}`,
        body: () => {
          const map = m.topic_id === null ? undefined : topicTelegram(db, m.topic_id);
          const here = map && map.chat_id === ch.chat_id ? map : undefined;
          return {
            chat_id: ch.chat_id,
            ...fileBody(f),
            ...(here && ch.is_forum ? { message_thread_id: here.thread } : {}),
            ...(here && !ch.is_forum ? { reply_parameters: { message_id: here.thread, allow_sending_without_reply: true } } : {}),
          };
        },
      });
    }
  }

  const off = bus.on((ev) => {
    try {
      if (ev.type === "room.topic") onTopic(ev.room_id, ev.topic);
      else if (ev.type === "room.message") onRoomMessage(ev.room_id, ev.message);
    } catch (err) {
      log(`событие ${ev.type}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  return {
    onMessage,
    onEdited,
    outbox,
    dispose() {
      off();
      outbox.dispose();
    },
  };
}
