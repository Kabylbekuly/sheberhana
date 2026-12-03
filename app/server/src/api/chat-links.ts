import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { ChatLinksView } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { chatLinksView, chatsForTask } from "../db/chat-links.ts";
import { getChat } from "../db/chats.ts";
import { getProject } from "../db/projects.ts";
import { cardsChanged, postCard } from "../chats/cards.ts";
import { actorOf } from "./users.ts";

// Чат и доска (SPR-59): живое состояние карточек и «Задачи чата» одним запросом, вопрос исполнителя по задаче чата —
// карточкой question в этот чат. GET …/links с телефона открыт на чтение намеренно, как сами чаты и их сообщения
// (PHONE_READ_DENY в token.ts его не закрывает). Ответ на вопрос — прежний POST …/tasks/:id/answer, нового маршрута нет.
// Аргументы и результат запросов подтверждения — данные машины (check — команда оболочки, вывод инструмента): их видит
// только владелец по токену или куке сайта (явное разрешение); телефону и любому другому актору они урезаются.

/** Вид без данных машины: у запросов подтверждения остаются id, инструмент и статус, args — {}, result — "". */
export function hideConfirmDetails(view: ChatLinksView): ChatLinksView {
  return {
    ...view,
    confirms: view.confirms.map((c) => ({ ...c, requests: c.requests.map((r) => ({ ...r, args: {}, result: "" })) })),
  };
}

function posInt(raw: unknown, what: string): number {
  if (typeof raw !== "string" || !/^[1-9]\d{0,14}$/.test(raw)) {
    throw new BoardError("bad_request", `неверный ${what}: ${typeof raw === "string" ? raw : "ожидается число"}`);
  }
  return Number(raw);
}

/** Есть ли уже в чате карточка вопроса по этому событию паузы (после перезапуска тоже). */
function hasQuestionCard(db: DatabaseSync, chatId: number, taskId: string, eventId: number): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM chat_messages
         WHERE chat_id = ? AND kind = 'card' AND json_valid(text)
           AND json_extract(text, '$.type') = 'question'
           AND json_extract(text, '$.task_id') = ? AND json_extract(text, '$.event_id') = ?
         LIMIT 1`,
      )
      .get(chatId, taskId, eventId) !== undefined
  );
}

/**
 * Подписка на шину: пауза с вопросом (sheber ask) по задаче, связанной с чатом, → карточка question в каждый такой чат
 * (повтор того же события — без второй карточки); изменение связанной задачи → chat.cards. Возвращает отписку.
 */
export function watchChatLinks(db: DatabaseSync, bus: EventBus): () => void {
  return bus.on((e) => {
    if (e.type === "task.event") {
      if (e.event.kind !== "hold") return;
      const asked = db
        .prepare("SELECT 1 FROM task_questions WHERE project_id = ? AND task_id = ?")
        .get(e.project_id, e.task_id);
      if (!asked) return;
      for (const chatId of chatsForTask(db, e.project_id, e.task_id)) {
        try {
          if (hasQuestionCard(db, chatId, e.task_id, e.event.id)) continue;
          postCard(db, bus, { project_id: e.project_id, chat_id: chatId, card: { type: "question", task_id: e.task_id, event_id: e.event.id } });
          cardsChanged(bus, e.project_id, chatId);
        } catch {
          // чат удалён между запросами — остальные чаты получают карточку
        }
      }
      return;
    }
    if (e.type === "task.changed") {
      for (const chatId of chatsForTask(db, e.project_id, e.task.id)) cardsChanged(bus, e.project_id, chatId);
    }
  });
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, bus } = ctx;
  const off = watchChatLinks(db, bus);

  app.get<{ Params: { pid: string; id: string } }>("/api/projects/:pid/chats/:id/links", async (req): Promise<ChatLinksView> => {
    const pid = posInt(req.params.pid, "id проекта");
    if (!getProject(db, pid)) throw new BoardError("not_found", `проект ${pid} не найден`);
    const id = posInt(req.params.id, "id чата");
    if (!getChat(db, pid, id)) throw new BoardError("not_found", `чат ${id} не найден`);
    const view = chatLinksView(db, pid, id);
    return actorOf(req, db).kind === "owner" ? view : hideConfirmDetails(view);
  });

  app.addHook("onClose", async () => {
    off();
  });
}
