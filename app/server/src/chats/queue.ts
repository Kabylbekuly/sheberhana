import type { DatabaseSync } from "node:sqlite";
import type { ChatTurnState } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { getChatTurnRow, markAnswered, pendingOwnerMessages } from "../db/chats.ts";

// Очередь ходов чата проекта (SPR-58): на чат не больше одного хода; сообщение владельца во время хода ждёт,
// после хода (в finally) — следующий ход, если пришли новые неотвеченные; разные чаты идут независимо.
// «Остановить» прерывает ход и снимает очередь чата (отмечает отвеченными все сообщения владельца).
// Сам ход — run (chats/turn.ts: runChatTurn); кто зовёт enqueue — api/chat-turns.ts по событию chat.message.

export interface ChatTurnRunCall {
  chat_id: number;
  signal: AbortSignal;
}

export interface ChatTurnsDeps {
  db: DatabaseSync;
  bus: EventBus;
  /** Ход чата; ошибка не ломает очередь. */
  run: (call: ChatTurnRunCall) => Promise<unknown>;
}

export interface ChatTurns {
  /** Новое сообщение владельца: запустить ход или (если ход идёт) поставить в очередь. */
  enqueue(chatId: number): void;
  /** Прервать ход и снять очередь чата; хода нет — undefined. */
  stop(chatId: number): ChatTurnState | undefined;
  state(chatId: number): ChatTurnState;
  /** Прервать все ходы и дождаться их. Не бросает. */
  close(): Promise<void>;
}

interface Active {
  project_id: number;
  controller: AbortController;
  /** Последнее сообщение владельца, взятое этим ходом (или снятое «Остановить»). */
  upto: number;
  run_id: number | null;
  done: Promise<void>;
}

export function createChatTurns(deps: ChatTurnsDeps): ChatTurns {
  const { db, bus } = deps;
  const active = new Map<number, Active>();
  let closed = false;

  /** Сообщения владельца, которые ждут следующего хода (новее взятых текущим ходом). */
  const queuedOf = (chatId: number, a: Active): number => {
    try {
      return pendingOwnerMessages(db, chatId).filter((m) => m.id > a.upto).length;
    } catch {
      return 0;
    }
  };

  const stateOf = (chatId: number): ChatTurnState => {
    const a = active.get(chatId);
    if (!a) return { chat_id: chatId, state: "idle", run_id: null, queued: 0 };
    return { chat_id: chatId, state: "running", run_id: a.run_id, queued: queuedOf(chatId, a) };
  };

  const emit = (chatId: number, projectId: number) => {
    bus.emit({ type: "chat.turn", project_id: projectId, ...stateOf(chatId) });
  };

  const start = (chatId: number): void => {
    if (closed || active.has(chatId)) return;
    const row = getChatTurnRow(db, chatId);
    if (!row) return;
    const pending = pendingOwnerMessages(db, chatId);
    if (pending.length === 0) return;
    const a: Active = {
      project_id: row.project_id,
      controller: new AbortController(),
      upto: pending.at(-1)!.id,
      run_id: null,
      done: Promise.resolve(),
    };
    active.set(chatId, a);
    emit(chatId, a.project_id);
    a.done = (async () => {
      try {
        await deps.run({ chat_id: chatId, signal: a.controller.signal });
      } catch {
        /* ход не должен бросать; если бросил — очередь чата живёт дальше */
      } finally {
        active.delete(chatId);
        try {
          emit(chatId, a.project_id);
          // сообщения, пришедшие во время хода, — следующим ходом; взятые и снятые не повторяем
          if (!closed && pendingOwnerMessages(db, chatId).some((m) => m.id > a.upto)) start(chatId);
        } catch {
          /* база закрыта или чат удалён — следующего хода нет */
        }
      }
    })();
  };

  // run_id хода — из первого шага этого чата на шине
  const off = bus.on((e) => {
    if (e.type !== "chat.step") return;
    const a = active.get(e.chat_id);
    if (!a || a.run_id !== null) return;
    a.run_id = e.run_id;
    emit(e.chat_id, a.project_id);
  });

  return {
    enqueue(chatId) {
      if (closed) return;
      const a = active.get(chatId);
      if (a) {
        emit(chatId, a.project_id);
        return;
      }
      start(chatId);
    },
    stop(chatId) {
      const a = active.get(chatId);
      if (!a) return undefined;
      a.controller.abort();
      // «Остановить» значит «хватит»: ждущие сообщения владельца снимаются, следующего хода не будет
      const last = pendingOwnerMessages(db, chatId).at(-1);
      if (last) {
        markAnswered(db, chatId, last.id);
        a.upto = Math.max(a.upto, last.id);
      }
      emit(chatId, a.project_id);
      return stateOf(chatId);
    },
    state: stateOf,
    async close() {
      closed = true;
      off();
      while (active.size > 0) {
        const all = [...active.values()];
        for (const a of all) a.controller.abort();
        await Promise.allSettled(all.map((a) => a.done));
      }
    },
  };
}
