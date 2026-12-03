import type { FastifyInstance } from "fastify";
import path from "node:path";
import { CHAT_READ_ONLY_MESSAGE, StartCritiqueSchema, parseRoleMentions } from "@sheberhana/shared";
import type { ChatCritiqueState, ChatTurnState } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";
import { BoardError } from "../core/errors.ts";
import { listChatRoles } from "../db/chat-roles.ts";
import { addChatMessage, getChat } from "../db/chats.ts";
import { getProject } from "../db/projects.ts";
import { createChatCritique } from "../chats/critique.ts";
import { createChatTurns } from "../chats/queue.ts";
import { revokeStaleChatKeys } from "../chats/hands.ts";
import { runRoleTurn } from "../chats/role-turn.ts";
import { runChatTurn } from "../chats/turn.ts";

// Ходы основной модели в чате проекта (SPR-58): сообщение владельца (chat.message, author owner) → очередь ходов
// чата (chats/queue.ts). Маршруты: состояние хода и «Остановить». Маршрутов нет в USER_ROUTES — только владелец,
// как api/chats.ts. Нет папки планов или движков — маршруты есть, ход не запускается, в чат — системное сообщение.
// После перезапуска неотвеченные сообщения сами не запускаются — их возьмёт следующий ход чата.
// Руки хода на доске (SPR-59-SERVER-CHAT_HANDS): ходу передаётся адрес /mcp этого сервиса — ключ чата создаёт ход.
// Критика ролей (SPR-60-SERVER-CHAT_CRITIQUE): POST …/critique — ходы ролей чата параллельно (chats/critique.ts);
// сообщение владельца с role_key (@роль этого чата, ставит api/chats.ts) — ходы названных ролей вместо хода основной
// модели; «Остановить» обрывает и то и другое. GET …/critique открыт телефону, как …/turn; POST закрыт намеренно —
// PHONE_WRITE_ALLOW (token.ts) его не открывает, как и сами сообщения чата.

function posInt(raw: unknown, what: string): number {
  if (typeof raw !== "string" || !/^[1-9]\d{0,14}$/.test(raw)) {
    throw new BoardError("bad_request", `неверный ${what}: ${typeof raw === "string" ? raw : "ожидается число"}`);
  }
  return Number(raw);
}

/**
 * Адрес MCP сервиса для рук хода чата: порт — из адреса, который слушает сервер (после listen). Сервис слушает
 * 127.0.0.1 (main.ts); не слушает (inject в тестах) или слушает сокет — undefined, ход без рук.
 */
export function chatMcpUrl(app: Pick<FastifyInstance, "server">): string | undefined {
  const a = app.server.listening ? app.server.address() : null;
  return a && typeof a === "object" && a.port > 0 ? `http://127.0.0.1:${a.port}/mcp` : undefined;
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const mcpUrl = () => chatMcpUrl(app);
  const { db, bus, engines, plansDir, logsDir } = ctx;
  // ключи ходов, переживших сбой или kill сервиса (finally хода не выполнился), — отозвать при старте
  try {
    revokeStaleChatKeys(db);
  } catch {
    /* база недоступна — тогда и ходов не будет; повтор — перед каждым ходом с руками */
  }
  const disabled = !plansDir
    ? "у сервиса нет рабочей папки ходов"
    : Object.keys(engines).length === 0
      ? "у сервиса нет движков моделей"
      : undefined;

  const dir = plansDir ? path.join(path.dirname(plansDir), "chats") : "";
  const turns = plansDir && !disabled
    ? createChatTurns({
        db,
        bus,
        run: (call) => runChatTurn({ db, bus, engines, dir, mcpUrl, ...(logsDir ? { logsDir } : {}) }, call),
      })
    : undefined;
  // критика ролей (SPR-60): одна на сервис, как turns; ход роли — те же зависимости, без рук (mcpUrl)
  const critique = plansDir && !disabled
    ? createChatCritique({
        db,
        bus,
        run: (call) => runRoleTurn({ db, bus, engines, dir, ...(logsDir ? { logsDir } : {}) }, call),
      })
    : undefined;

  const notStarted = (projectId: number, chatId: number) => {
    const message = addChatMessage(db, {
      chat_id: chatId,
      author: "system",
      kind: "system",
      text: `Ход не запущен: ${disabled ?? "очередь ходов недоступна"}`,
    });
    bus.emit({ type: "chat.message", project_id: projectId, chat_id: chatId, message });
  };
  const rolesOf = (chatId: number) => listChatRoles(db, chatId).map((r) => ({ key: r.role_key, title: r.title }));

  const off = bus.on((e) => {
    // роль убрали из чата (api/chat-roles.ts шлёт chat.changed) — её идущий ход обрывается сразу
    if (e.type === "chat.changed") {
      if (critique && critique.state(e.chat.id).running.length > 0) {
        critique.prune(e.chat.id, listChatRoles(db, e.chat.id).map((r) => r.role_key));
      }
      return;
    }
    if (e.type !== "chat.message" || e.message.author !== "owner") return;
    // сообщение с @ролью этого чата (api/chats.ts ставит role_key) — ходы названных ролей, основная модель не отвечает
    const addressed = e.message.role_key;
    if (addressed !== null) {
      if (!critique) return notStarted(e.project_id, e.chat_id);
      const keys = parseRoleMentions(e.message.text, rolesOf(e.chat_id));
      critique.start(e.chat_id, keys.length > 0 ? keys : [addressed], { kind: "mention", message: e.message });
      return;
    }
    if (turns) {
      turns.enqueue(e.chat_id);
      return;
    }
    notStarted(e.project_id, e.chat_id);
  });

  const chatOf = (rawPid: unknown, rawId: unknown) => {
    const pid = posInt(rawPid, "id проекта");
    if (!getProject(db, pid)) throw new BoardError("not_found", `проект ${pid} не найден`);
    const id = posInt(rawId, "id чата");
    const chat = getChat(db, pid, id);
    if (!chat) throw new BoardError("not_found", `чат ${id} не найден`);
    return chat;
  };
  const idle = (chatId: number): ChatTurnState => ({ chat_id: chatId, state: "idle", run_id: null, queued: 0 });

  app.get<{ Params: { pid: string; id: string } }>("/api/projects/:pid/chats/:id/turn", async (req): Promise<ChatTurnState> => {
    const chat = chatOf(req.params.pid, req.params.id);
    return turns ? turns.state(chat.id) : idle(chat.id);
  });

  // «Остановить» обрывает всё, что идёт в чате: ход основной модели и ходы ролей; ответ — ChatTurnState, как раньше
  app.post<{ Params: { pid: string; id: string } }>("/api/projects/:pid/chats/:id/stop", async (req): Promise<ChatTurnState> => {
    const chat = chatOf(req.params.pid, req.params.id);
    const state = turns?.stop(chat.id);
    const roles = critique?.stop(chat.id);
    if (!state && !roles) throw new BoardError("conflict", `в чате ${chat.id} нет идущего хода`);
    return state ?? turns?.state(chat.id) ?? idle(chat.id);
  });

  app.get<{ Params: { pid: string; id: string } }>("/api/projects/:pid/chats/:id/critique", async (req): Promise<ChatCritiqueState> => {
    const chat = chatOf(req.params.pid, req.params.id);
    return critique ? critique.state(chat.id) : { chat_id: chat.id, running: [] };
  });

  // «Критика ролей»: без roles — все роли чата, сразу и параллельно
  app.post<{ Params: { pid: string; id: string } }>("/api/projects/:pid/chats/:id/critique", async (req): Promise<ChatCritiqueState> => {
    const chat = chatOf(req.params.pid, req.params.id);
    const body = parseBody(StartCritiqueSchema, req.body ?? {});
    if (getProject(db, chat.project_id)?.archived) throw new BoardError("conflict", `проект ${chat.project_id} отключён`);
    if (chat.read_only) throw new BoardError("conflict", CHAT_READ_ONLY_MESSAGE);
    if (chat.archived) throw new BoardError("conflict", `чат ${chat.id} в архиве`);
    const inChat = listChatRoles(db, chat.id).map((r) => r.role_key);
    if (inChat.length === 0) throw new BoardError("conflict", `в чате ${chat.id} нет ролей: добавьте роль`);
    const foreign = (body.roles ?? []).filter((k) => !inChat.includes(k));
    if (foreign.length > 0) throw new BoardError("bad_request", `роли ${foreign.join(", ")} нет в чате ${chat.id}`);
    if (!critique) {
      notStarted(chat.project_id, chat.id);
      return { chat_id: chat.id, running: [] };
    }
    return critique.start(chat.id, body.roles ?? inChat, { kind: "critique" });
  });

  app.addHook("onClose", async () => {
    off();
    await Promise.all([turns?.close(), critique?.close()]);
  });
}
