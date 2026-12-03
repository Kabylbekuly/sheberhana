import type { DatabaseSync } from "node:sqlite";
import { CHAT_ROLES_MAX } from "@sheberhana/shared";
import type { ChatCritiqueState } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { getChatTurnRow } from "../db/chats.ts";
import type { RoleRequest } from "./role-prompt.ts";

// «Критика ролей» и @роль (SPR-60-SERVER-CHAT_CRITIQUE): ходы ролей чата идут параллельно, без раундов, ведущего
// и кворума. Роль, у которой ход уже идёт, повторно не запускается; в чате одновременно не больше CHAT_ROLES_MAX ролей.
// «Остановить» обрывает все роли чата. Сам ход роли — run (chats/role-turn.ts: runRoleTurn); кто зовёт — api/chat-turns.ts.
// Образец — очередь основной модели (chats/queue.ts), но без очереди: сообщения ролям не копятся.

export interface ChatCritiqueRunCall {
  chat_id: number;
  role_key: string;
  request: RoleRequest;
  signal: AbortSignal;
}

export interface ChatCritiqueDeps {
  db: DatabaseSync;
  bus: EventBus;
  /** Ход одной роли; ошибка не ломает другие роли. */
  run: (call: ChatCritiqueRunCall) => Promise<unknown>;
}

export interface ChatCritique {
  /** Запустить ходы ролей чата. Больше CHAT_ROLES_MAX ключей — RangeError; уже идущая роль пропускается,
   *  оборванная (stop/prune), но ещё не закончившая — получает новый ход после конца старого. */
  start(chatId: number, roleKeys: readonly string[], request: RoleRequest): ChatCritiqueState;
  /** Оборвать все ходы ролей чата; ходов нет — undefined. */
  stop(chatId: number): ChatCritiqueState | undefined;
  /** Оборвать ходы ролей чата, которых нет в keep (роль убрали из чата); оборванных нет — false. */
  prune(chatId: number, keep: readonly string[]): boolean;
  state(chatId: number): ChatCritiqueState;
  /** Оборвать все ходы и дождаться их. Не бросает. */
  close(): Promise<void>;
}

interface RoleActive {
  controller: AbortController;
  done: Promise<void>;
}

interface ChatActive {
  project_id: number;
  roles: Map<string, RoleActive>;
}

export function createChatCritique(deps: ChatCritiqueDeps): ChatCritique {
  const { db, bus } = deps;
  const active = new Map<number, ChatActive>();
  let closed = false;

  // run_id хода роли наружу не выходит (runRoleTurn его не отдаёт до конца хода) — в состоянии null, «ещё не известен»
  const stateOf = (chatId: number): ChatCritiqueState => ({
    chat_id: chatId,
    running: [...(active.get(chatId)?.roles.keys() ?? [])].map((role_key) => ({ role_key, run_id: null })),
  });

  const emit = (chatId: number, projectId: number) => {
    try {
      bus.emit({ type: "chat.critique", project_id: projectId, ...stateOf(chatId) });
    } catch {
      /* подписчик шины упал — ход роли от этого не страдает */
    }
  };

  // prev — оборванный ход той же роли: новый ждёт его конца, чтобы два хода роли не писали одну сессию разом
  const launch = (chatId: number, c: ChatActive, key: string, request: RoleRequest, prev?: Promise<void>) => {
    const r: RoleActive = { controller: new AbortController(), done: Promise.resolve() };
    c.roles.set(key, r);
    r.done = (async () => {
      try {
        if (prev) await prev;
        await deps.run({ chat_id: chatId, role_key: key, request, signal: r.controller.signal });
      } catch {
        /* ход роли не должен бросать; если бросил — остальные роли идут дальше */
      } finally {
        // оборванный ход не снимает пришедший ему на смену
        if (c.roles.get(key) === r) c.roles.delete(key);
        if (c.roles.size === 0 && active.get(chatId) === c) active.delete(chatId);
        emit(chatId, c.project_id);
      }
    })();
  };

  return {
    start(chatId, roleKeys, request) {
      const keys = [...new Set(roleKeys)];
      if (keys.length > CHAT_ROLES_MAX) throw new RangeError(`ролей больше ${CHAT_ROLES_MAX}`);
      if (closed || keys.length === 0) return stateOf(chatId);
      let c = active.get(chatId);
      if (!c) {
        const row = getChatTurnRow(db, chatId);
        if (!row) return stateOf(chatId);
        c = { project_id: row.project_id, roles: new Map() };
      }
      let started = 0;
      for (const key of keys) {
        const prev = c.roles.get(key);
        // идущий ход не дублируется; оборванный (stop/prune) ещё доигрывает — новый ход встаёт следом, просьба не теряется
        if (prev && !prev.controller.signal.aborted) continue;
        if (!prev && c.roles.size >= CHAT_ROLES_MAX) continue;
        if (!active.has(chatId)) active.set(chatId, c);
        launch(chatId, c, key, request, prev?.done);
        started += 1;
      }
      if (started > 0) emit(chatId, c.project_id);
      return stateOf(chatId);
    },
    stop(chatId) {
      const c = active.get(chatId);
      if (!c) return undefined;
      for (const r of c.roles.values()) r.controller.abort();
      // ходы закончатся сами (finally снимет роль и разошлёт пустое состояние); ответ — что ещё доигрывает
      return stateOf(chatId);
    },
    prune(chatId, keep) {
      const c = active.get(chatId);
      if (!c) return false;
      let aborted = false;
      for (const [key, r] of c.roles) {
        if (keep.includes(key) || r.controller.signal.aborted) continue;
        r.controller.abort();
        aborted = true;
      }
      return aborted;
    },
    state: stateOf,
    async close() {
      closed = true;
      while (active.size > 0) {
        const all = [...active.values()].flatMap((c) => [...c.roles.values()]);
        for (const r of all) r.controller.abort();
        await Promise.allSettled(all.map((r) => r.done));
      }
    },
  };
}
