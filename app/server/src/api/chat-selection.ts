import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { CHAT_READ_ONLY_MESSAGE, CHAT_TEXT_MAX, ChatSelectionSchema } from "@sheberhana/shared";
import type { ChatLink, ChatMessage, ChatSelection } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { getChatLink, insertChatLink, updateChatLink } from "../db/chat-links.ts";
import { addChatMessage, getChat } from "../db/chats.ts";
import { getProject } from "../db/projects.ts";
import { DbError, withTx } from "../db/tx.ts";
import { cardsChanged } from "../chats/cards.ts";
import { cutText, messagesBlock, selectedMessages, startChatPlanQueue } from "../chats/plan-queue.ts";
import { quote } from "../chats/prompt.ts";

// «Создать задачу» и «Создать план» из выделенных сообщений чата (SPR-59-SERVER-CHAT_SELECTION).
// POST /api/projects/:pid/chats/:id/selection — только владелец: маршрута нет в USER_ROUTES, телефону запись закрыта
// (PHONE_WRITE_ALLOW в token.ts его не открывает) — намеренно, как сами сообщения чата.
// task — сообщение владельца с просьбой и связь drafting: черновик пишет основная модель обычным ходом (chat.message → ход),
//   публикует черновик владелец на сайте. Ход ответил на просьбу, а связь всё ещё drafting → failed «модель не создала черновик».
// plan — связь queued и карточка plan, план идёт через очередь проекта (chats/plan-queue.ts); утверждает его владелец.

export const NO_PLANNER = "планирование не настроено: не задана папка планов";
export const NO_DRAFT = "модель не создала черновик";

function posInt(raw: unknown, what: string): number {
  if (typeof raw !== "string" || !/^[1-9]\d{0,14}$/.test(raw)) {
    throw new BoardError("bad_request", `неверный ${what}: ${typeof raw === "string" ? raw : "ожидается число"}`);
  }
  return Number(raw);
}

function mapDb<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof DbError) throw new BoardError(e.code === "not_found" ? "not_found" : "bad_request", e.message);
    throw e;
  }
}

/** Текст просьбы владельца: номера сообщений и выделенное цитатой; влезает в CHAT_TEXT_MAX. */
export function requestText(messageIds: readonly number[], excerpt: string, block: string): string {
  const head = `Создай черновик задачи из сообщений ${messageIds.map((id) => `№${id}`).join(", ")} этого чата.`;
  const label = excerpt.trim() !== "" ? "Выделенный отрывок:" : "Выделенные сообщения:";
  const body = excerpt.trim() !== "" ? excerpt : block;
  const room = CHAT_TEXT_MAX - head.length - label.length - 3;
  let q = quote(body);
  // цитата режется уже с «> » в начале строк — обрезка не выводит текст из цитаты
  if (q.length > room) q = `${cutText(q, room - 1)}…`;
  return `${head}\n\n${label}\n${q}`;
}

const sameIds = (a: readonly number[], b: readonly number[]): boolean => {
  const x = [...new Set(a)].sort((p, q) => p - q);
  const y = [...new Set(b)].sort((p, q) => p - q);
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

/** Тот же выбор уже сделан и ещё в работе: связь того же вида с теми же сообщениями и отрывком. */
function sameSelection(db: DatabaseSync, chatId: number, sel: ChatSelection, excerpt: string): ChatLink | undefined {
  const statuses = sel.mode === "task" ? ["drafting"] : ["queued", "planning"];
  const rows = db
    .prepare(
      `SELECT id FROM chat_links WHERE chat_id = ? AND kind = ? AND excerpt = ?
         AND status IN (SELECT value FROM json_each(?)) ORDER BY id`,
    )
    .all(chatId, sel.mode, excerpt, JSON.stringify(statuses)) as Array<Record<string, unknown>>;
  for (const r of rows) {
    const link = getChatLink(db, Number(r.id));
    if (link && sameIds(link.message_ids, sel.message_ids)) return link;
  }
  return undefined;
}

/**
 * Связи drafting чата (или всех чатов), на просьбу которых ход уже ответил (request_message_id <= answered_id), → failed.
 * На каждый изменённый чат — chat.cards. Возвращает число закрытых связей.
 */
export function failAnsweredDrafts(db: DatabaseSync, bus: EventBus, chatId?: number): number {
  const rows = db
    .prepare(
      `SELECT l.id, l.project_id, l.chat_id FROM chat_links l JOIN chats c ON c.id = l.chat_id
       WHERE l.kind = 'task' AND l.status = 'drafting' AND l.request_message_id IS NOT NULL
         AND l.request_message_id <= c.answered_id ${chatId !== undefined ? "AND l.chat_id = ?" : ""}
       ORDER BY l.id`,
    )
    .all(...(chatId !== undefined ? [chatId] : [])) as Array<Record<string, unknown>>;
  const chats = new Map<number, number>();
  let closed = 0;
  for (const r of rows) {
    // ошибка на одной связи не оставляет остальные в drafting и не лишает изменённые чаты chat.cards
    try {
      updateChatLink(db, Number(r.id), { status: "failed", error: NO_DRAFT });
      chats.set(Number(r.chat_id), Number(r.project_id));
      closed += 1;
    } catch (err) {
      console.error(`связь чата №${String(r.id)}: не закрыта без черновика — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const [chat, pid] of chats) {
    try {
      cardsChanged(bus, pid, chat);
    } catch (err) {
      console.error(`чат №${chat}: chat.cards не разослан — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return closed;
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, bus, planner } = ctx;
  const queue = startChatPlanQueue({ db, bus, planner });

  const off = bus.on((e) => {
    if (e.type !== "chat.turn" || e.state !== "idle") return;
    try {
      failAnsweredDrafts(db, bus, e.chat_id);
    } catch (err) {
      console.error(`чат №${e.chat_id}: черновики без ответа не закрыты — ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // при старте: просьбы, на которые ход ответил до перезапуска, и планы, прерванные перезапуском
  try {
    failAnsweredDrafts(db, bus);
  } catch (err) {
    console.error(`черновики чатов не разобраны при старте — ${err instanceof Error ? err.message : String(err)}`);
  }
  if (planner) {
    queue.resolveAll().catch((err: unknown) => {
      console.error(`планы чатов не разобраны при старте — ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  app.post<{ Params: { pid: string; id: string } }>("/api/projects/:pid/chats/:id/selection", async (req, reply): Promise<ChatLink> => {
    const pid = posInt(req.params.pid, "id проекта");
    const project = getProject(db, pid);
    if (!project) throw new BoardError("not_found", `проект ${pid} не найден`);
    const id = posInt(req.params.id, "id чата");
    const chat = getChat(db, pid, id);
    if (!chat) throw new BoardError("not_found", `чат ${id} не найден`);
    const sel = parseBody(ChatSelectionSchema, req.body);
    if (project.archived) throw new BoardError("conflict", `проект ${pid} отключён`);
    if (chat.read_only) throw new BoardError("conflict", CHAT_READ_ONLY_MESSAGE);
    if (chat.archived) throw new BoardError("conflict", `чат ${chat.id} в архиве`);
    const ids = [...new Set(sel.message_ids)];
    const messages = selectedMessages(db, chat.id, ids);
    if (messages.length !== ids.length) {
      const known = new Set(messages.map((m) => m.id));
      const foreign = ids.filter((m) => !known.has(m));
      throw new BoardError("bad_request", `сообщения ${foreign.map((m) => `№${m}`).join(", ")} не из чата ${chat.id}`);
    }
    const excerpt = (sel.excerpt ?? "").trim();
    if (sel.mode === "plan" && !planner) throw new BoardError("conflict", NO_PLANNER);

    if (sel.mode === "task") {
      const out = mapDb(() =>
        withTx(db, () => {
          const prev = sameSelection(db, chat.id, sel, excerpt);
          if (prev) return { link: prev, request: undefined as ChatMessage | undefined };
          const request = addChatMessage(db, {
            chat_id: chat.id,
            author: "owner",
            kind: "message",
            text: requestText(ids, excerpt, messagesBlock(messages)),
          });
          const link = insertChatLink(db, {
            chat_id: chat.id,
            kind: "task",
            status: "drafting",
            message_ids: ids,
            excerpt,
            request_message_id: request.id,
          });
          return { link, request };
        }),
      );
      if (!out.request) return out.link;
      // после коммита: связь уже есть, когда ход возьмёт просьбу
      bus.emit({ type: "chat.message", project_id: pid, chat_id: chat.id, message: out.request });
      cardsChanged(bus, pid, chat.id);
      reply.code(201);
      return out.link;
    }

    const out = mapDb(() =>
      withTx(db, () => {
        const prev = sameSelection(db, chat.id, sel, excerpt);
        if (prev) return { link: prev, card: undefined as ChatMessage | undefined };
        const link = insertChatLink(db, { chat_id: chat.id, kind: "plan", status: "queued", message_ids: ids, excerpt });
        const card = addChatMessage(db, {
          chat_id: chat.id,
          author: "system",
          kind: "card",
          text: JSON.stringify({ type: "plan", link_id: link.id }),
        });
        return { link: updateChatLink(db, link.id, { card_message_id: card.id }) ?? link, card };
      }),
    );
    if (!out.card) return out.link;
    bus.emit({ type: "chat.message", project_id: pid, chat_id: chat.id, message: out.card });
    cardsChanged(bus, pid, chat.id);
    // связь уже записана: сбой очереди не отклоняет выбор — связь ждёт в queued
    await queue.kick(pid);
    reply.code(201);
    return getChatLink(db, out.link.id) ?? out.link;
  });

  app.addHook("onClose", async () => {
    off();
    queue.stop();
    await queue.idle();
  });
}
