import type { DatabaseSync } from "node:sqlite";
import { topicCode } from "@sheberhana/shared";
import type { Plan, RoomMessage, Topic } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { getTopic, getTopicByNum, listProposals } from "../db/rooms.ts";
import { getRoomTelegram } from "../db/rooms-telegram.ts";
import type { RoomChannel } from "../db/rooms-telegram.ts";
import type { TgCallbackQuery, TgMessage, TgUser } from "../notify/telegram.ts";
import { scrubToken } from "../notify/telegram.ts";
import { parseVerdictProposal } from "./agent-actions.ts";
import { NO_MEMBER, presserOf, pressButton, replyButton } from "./telegram-buttons-act.ts";
import type { ActContext, Outcome } from "./telegram-buttons-act.ts";
import { conclusionCard, draftCard, parseButtonData, proposalCard, retestCard, signalCard, verdictCard } from "./telegram-buttons-cards.ts";
import type { ButtonData, Card } from "./telegram-buttons-cards.ts";
import { topicTelegram } from "./telegram-bridge-db.ts";
import { scrubOutgoing } from "./telegram-format.ts";
import type { ScrubOptions } from "./telegram-format.ts";
import type { RoomTelegramApi } from "./telegram-link.ts";
import type { TelegramOutbox } from "./telegram-outbox.ts";

// Кнопки чата команды в группе Telegram (docs/TEAM-CHAT.md, «Telegram и другие каналы», SPR-45 TG_ROOM_BUTTONS).
// Карточки с кнопками бот присылает в тему сам, по событиям шины: новый сигнал → «Беру в разбор», перепроверка →
// ✓/✗, предложение разбора агента → «Согласен»/«Нет», черновик задачи обращения → «В работу», предложение
// обсуждения → 👍/👎, вывод → «Принять»/«Доработать». Нажатия (callback_query) приходят из роутера
// (rooms/telegram-router.ts), права и действия — rooms/telegram-buttons-act.ts. ✗, 👎 и «Доработать» просят ответ
// текстом (reply) — его перехватывает onReply раньше моста, в чат он не пишется. Ожидание ответа — в памяти.

export interface TelegramButtonsDeps {
  db: DatabaseSync;
  bus: EventBus;
  board: Board;
  api: RoomTelegramApi;
  /** Очередь отправки моста: карточки идут после сообщений темы. */
  outbox: TelegramOutbox;
  now?: () => Date;
  log?: (msg: string) => void;
  scrub?: () => ScrubOptions;
  startQuickTask?: ((projectId: number, data: { text: string }) => Promise<Plan>) | undefined;
  startOrchestra?: ((orchestraId: number) => void) | undefined;
  /** Сколько ждать ответа на ✗/👎/«Доработать»; по умолчанию 30 минут. */
  replyTtlMs?: number;
}

export interface TelegramButtons {
  /** Нажатие кнопки в связанной группе (router.onCallback). */
  onCallback(room: RoomChannel, cb: TgCallbackQuery): Promise<void>;
  /** Ответ на просьбу бота; true — ответ забран кнопкой и в чат не идёт. */
  onReply(room: RoomChannel, from: TgUser, msg: TgMessage): Promise<boolean>;
  dispose(): void;
}

interface Pending {
  data: ButtonData;
  chat_id: number;
  card_id: number;
  card_text: string;
  expires: number;
}

const TOAST_MAX = 200;
const CASE_DRAFT_STATUSES = new Set(["triage", "fixing", "escalated"]);
const PROPOSAL_RE = /^предложение П-(\d+) · /;

export function createTelegramButtons(deps: TelegramButtonsDeps): TelegramButtons {
  const { db, bus, api, outbox } = deps;
  const now = deps.now ?? (() => new Date());
  const ttl = deps.replyTtlMs ?? 30 * 60_000;
  const log = (m: string) => deps.log?.(scrubToken(`telegram/кнопки: ${m}`));
  const scrub = () => deps.scrub?.() ?? {};
  /** Последний статус темы, по которому уже прислана карточка: тема вернулась в статус — новая карточка. */
  const stage = new Map<number, string>();
  /** Уже отправленные карточки черновиков (задача), предложений разбора (сообщение) и обсуждения (предложение). */
  const sent = new Set<string>();
  /** Ждём ответ текстом: ключ chat:сообщение:пользователь (сообщение — просьба бота или сама карточка). */
  const pending = new Map<string, Pending>();
  const pkey = (chat: number, msg: number, user: number) => `${chat}:${msg}:${user}`;

  async function call(method: string, body: Record<string, unknown>): Promise<unknown> {
    try {
      return await api.callApi(method, body);
    } catch (err) {
      log(`${method}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  // ── карточки

  function sendCard(roomId: number, topicId: number, card: Card, what: string): void {
    const ch = getRoomTelegram(db, roomId);
    if (!ch || ch.chat_id === null) return;
    const chat = ch.chat_id;
    outbox.enqueue({
      chat_id: chat,
      method: "sendMessage",
      what,
      body: () => {
        const map = topicTelegram(db, topicId);
        const here = map && map.chat_id === chat ? map : undefined;
        return {
          chat_id: chat,
          text: card.text,
          link_preview_options: { is_disabled: true },
          reply_markup: { inline_keyboard: card.keyboard },
          ...(here && ch.is_forum ? { message_thread_id: here.thread } : {}),
          ...(here && !ch.is_forum ? { reply_parameters: { message_id: here.thread, allow_sending_without_reply: true } } : {}),
        };
      },
    });
  }

  const linked = (roomId: number) => {
    const ch = getRoomTelegram(db, roomId);
    return ch !== undefined && ch.chat_id !== null;
  };

  function onTopic(roomId: number, t: Topic): void {
    if (!linked(roomId)) return;
    if (stage.get(t.id) !== t.status) {
      stage.set(t.id, t.status);
      const card =
        t.kind === "case" && t.status === "signal"
          ? signalCard(t, scrub())
          : t.kind === "case" && t.status === "retest"
            ? retestCard(t, scrub())
            : t.kind === "discussion" && t.status === "conclusion"
              ? conclusionCard(t, scrub())
              : null;
      if (card) sendCard(roomId, t.id, card, `кнопки ${t.status} темы ${t.id}`);
    }
    if (t.kind === "case" && CASE_DRAFT_STATUSES.has(t.status)) {
      const tasks = db.prepare("SELECT id, title, status FROM tasks WHERE topic_id = ? ORDER BY created, id").all(t.id) as Record<string, unknown>[];
      tasks.forEach((r, i) => {
        const key = `wg:${String(r.id)}`;
        if (String(r.status) !== "draft" || sent.has(key)) return;
        sent.add(key);
        sendCard(roomId, t.id, draftCard(t, { id: String(r.id), title: String(r.title) }, i, scrub()), `черновик ${String(r.id)}`);
      });
    }
  }

  function onMessage(roomId: number, m: RoomMessage): void {
    if (m.topic_id === null || m.kind !== "action" || !linked(roomId)) return;
    const t = getTopic(db, m.topic_id);
    if (!t) return;
    const verdict = t.kind === "case" && t.status === "triage" ? parseVerdictProposal(m.text) : null;
    if (verdict && !sent.has(`va:${m.id}`)) {
      sent.add(`va:${m.id}`);
      const of = verdict.verdict === "duplicate" ? getTopicByNum(db, t.room_id, verdict.of) : undefined;
      const what = verdict.verdict === "duplicate" ? `закрыть как дубликат ${of ? topicCode(of) : `темы №${verdict.of}`}` : "закрыть как «не баг»";
      sendCard(roomId, t.id, verdictCard(t, m.id, what, scrub()), `предложение разбора ${m.id}`);
      return;
    }
    const num = t.kind === "discussion" ? PROPOSAL_RE.exec(m.text) : null;
    const p = num ? listProposals(db, t.id).find((x) => x.num === Number(num[1])) : undefined;
    if (p && p.status === "open" && !sent.has(`p:${p.id}`)) {
      sent.add(`p:${p.id}`);
      sendCard(roomId, t.id, proposalCard(t, p, scrub()), `предложение П-${p.num}`);
    }
  }

  const off = bus.on((ev) => {
    try {
      if (ev.type === "room.topic") onTopic(ev.room_id, ev.topic);
      else if (ev.type === "room.message") onMessage(ev.room_id, ev.message);
    } catch (err) {
      log(`событие ${ev.type}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // ── нажатия и ответы

  const toastText = (s: string) => {
    const t = scrubOutgoing(s, scrub());
    return t.length > TOAST_MAX ? `${t.slice(0, TOAST_MAX - 1)}…` : t;
  };

  /** Что сделать с карточкой после нажатия. */
  async function applyToCard(chat: number, cardId: number, cardText: string, out: Outcome): Promise<void> {
    if (out.mark) {
      const text = `${cardText}\n\n${scrubOutgoing(out.mark, scrub())}`.trim();
      await call("editMessageText", { chat_id: chat, message_id: cardId, text, link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [] } });
    } else if (out.text !== undefined) {
      await call("editMessageText", { chat_id: chat, message_id: cardId, text: out.text, link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: out.keyboard ?? [] } });
    } else if (out.keyboard || out.strip) {
      await call("editMessageReplyMarkup", { chat_id: chat, message_id: cardId, reply_markup: { inline_keyboard: out.keyboard ?? [] } });
    }
  }

  function context(room: RoomChannel, cardText: string): ActContext {
    return { db, bus, board: deps.board, room, now: now(), cardText, startQuickTask: deps.startQuickTask, startOrchestra: deps.startOrchestra };
  }

  async function onCallback(room: RoomChannel, cb: TgCallbackQuery): Promise<void> {
    const msg = cb.message;
    if (!msg?.chat || room.chat_id === null || msg.chat.id !== room.chat_id) return;
    const answer = (text: string) => call("answerCallbackQuery", { callback_query_id: cb.id, text: toastText(text) });
    const data = parseButtonData(cb.data);
    if (!data) {
      await answer("Кнопка устарела.");
      return;
    }
    const presser = presserOf(db, api.identity(), room.room_id, cb.from);
    if (!presser || !cb.from) {
      await answer(NO_MEMBER);
      return;
    }
    const cardText = msg.text ?? "";
    const out = await pressButton(context(room, cardText), data, presser);
    await answer(out.toast);
    if (out.ask) {
      const sentAsk = (await call("sendMessage", {
        chat_id: room.chat_id,
        text: toastText(out.ask),
        ...(msg.is_topic_message && msg.message_thread_id !== undefined ? { message_thread_id: msg.message_thread_id } : {}),
        reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
        reply_markup: { force_reply: true },
      })) as { message_id?: unknown } | null;
      const p: Pending = { data, chat_id: room.chat_id, card_id: msg.message_id, card_text: cardText, expires: now().getTime() + ttl };
      pending.set(pkey(room.chat_id, msg.message_id, cb.from.id), p);
      const askId = Number(sentAsk?.message_id);
      if (Number.isSafeInteger(askId)) pending.set(pkey(room.chat_id, askId, cb.from.id), p);
    }
    await applyToCard(room.chat_id, msg.message_id, cardText, out);
  }

  function dropPending(p: Pending): void {
    for (const [k, v] of pending) if (v === p) pending.delete(k);
  }

  async function onReply(room: RoomChannel, from: TgUser, msg: TgMessage): Promise<boolean> {
    const to = msg.reply_to_message?.message_id;
    if (to === undefined || room.chat_id === null) return false;
    const p = pending.get(pkey(room.chat_id, to, from.id));
    if (!p) return false;
    if (p.expires < now().getTime()) {
      dropPending(p);
      return false;
    }
    const replyTo = (text: string) =>
      call("sendMessage", {
        chat_id: room.chat_id,
        text: toastText(text),
        ...(msg.is_topic_message && msg.message_thread_id !== undefined ? { message_thread_id: msg.message_thread_id } : {}),
        reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
      });
    const text = (msg.text ?? msg.caption ?? "").trim();
    if (text === "") {
      await replyTo("Нужен ответ текстом — без него не засчитывается.");
      return true;
    }
    const presser = presserOf(db, api.identity(), room.room_id, from);
    if (!presser) return false;
    dropPending(p);
    const out = await replyButton(context(room, p.card_text), p.data, presser, text);
    if (!out.mark && out.text === undefined) await replyTo(out.toast);
    await applyToCard(p.chat_id, p.card_id, p.card_text, out);
    return true;
  }

  return {
    onCallback,
    onReply,
    dispose() {
      off();
      pending.clear();
    },
  };
}
