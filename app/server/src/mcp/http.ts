import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { MCP_LEVEL_RANK } from "@sheberhana/shared";
import type { ApiError, McpKey } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { cardsChanged, postCard } from "../chats/cards.ts";
import { chatsForTask, insertChatLink, listChatLinks, updateChatLink } from "../db/chat-links.ts";
import { createMcpRequest, findMcpKeyBinding, touchMcpKey } from "../db/mcp-keys.ts";
import { withTx } from "../db/tx.ts";
import { bearerMcpKey, checkAuthHeader } from "../token.ts";
import { callProject, chatArgs, chatProjectOnly, chatRule, taskRule } from "./chat-scope.ts";
import { callLevel, toolLevel } from "./levels.ts";
import { inputJsonSchema, MCP_TOOLS } from "./tools.ts";
import type { McpTool } from "./tools.ts";

/**
 * MCP (Model Context Protocol) поверх REST API: POST /mcp, транспорт Streamable HTTP без сессий,
 * ответы — application/json. Каждый инструмент превращается в запрос к /api/... того же сервиса,
 * так что проверки, ошибки и события — те же, что у сайта. Доступ (Authorization: Bearer): личный ключ MCP
 * (`qjk_…`, уровень read | write | manage, режим auto | ask — см. mcp/levels.ts и /api/mcp-keys) или общий токен
 * владельца — как manage + auto, с предупреждением в initialize.
 */

export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS =
  "sheberhana — доска задач, где задачи делают ИИ-исполнители в git-ветках task/<ID>. " +
  "Начните с list_projects, затем list_tasks. Новую работу проще всего завести через quick_task " +
  "(техлид сам распишет задачу и подзадачи, план утверждается approve_plan) или напрямую create_task. " +
  "Исполнителей запускает start_runners или start_task; что ждёт решения владельца — attention.";

type Id = string | number | null;
interface RpcRequest {
  jsonrpc?: unknown;
  id?: Id;
  method?: unknown;
  params?: any;
}

const rpcError = (id: Id, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const rpcResult = (id: Id, result: unknown) => ({ jsonrpc: "2.0", id, result });

/** Предупреждение в initialize для вызовов по общему токену владельца. */
export const LEGACY_WARNING =
  "Внимание: подключение по общему токену владельца (полные права manage). " +
  "Используйте личный ключ MCP с нужным уровнем прав — его выдаёт владелец (/api/mcp-keys).";

/**
 * Кто зовёт /mcp: key = null — общий токен владельца (manage + auto, как раньше);
 * chat — ключ хода чата (правила mcp/chat-scope.ts вместо уровня и режима ключа).
 */
export interface McpPrincipal {
  key: McpKey | null;
  chat?: { project_id: number; chat_id: number } | null;
}

/** Владелец по общему токену или действующий (не отозванный) ключ MCP; ни то ни другое — null. */
export function mcpPrincipal(db: DatabaseSync, header: string | undefined, token: string): McpPrincipal | null {
  if (checkAuthHeader(header, token)) return { key: null };
  const raw = bearerMcpKey(header);
  const found = raw ? findMcpKeyBinding(db, raw) : undefined;
  return found ? { key: found.key, chat: found.chat } : null;
}

/**
 * Задача создана из чата: связь drafting этого чата (самая старая без задачи) становится linked с этой задачей,
 * иначе новая связь task/linked; у связи без карточки — карточка task в ленту. Затем chat.cards.
 */
export function linkChatTask(db: DatabaseSync, bus: EventBus, input: { project_id: number; chat_id: number; task_id: string }): void {
  const link = withTx(db, () => {
    const drafting = listChatLinks(db, input.chat_id).find((l) => l.kind === "task" && l.status === "drafting" && l.task_id === null);
    return drafting
      ? updateChatLink(db, drafting.id, { status: "linked", task_id: input.task_id })!
      : insertChatLink(db, { chat_id: input.chat_id, kind: "task", status: "linked", task_id: input.task_id });
  });
  if (link.card_message_id === null) {
    const card = postCard(db, bus, { project_id: input.project_id, chat_id: input.chat_id, card: { type: "task", link_id: link.id } });
    updateChatLink(db, link.id, { card_message_id: card.id });
  }
  cardsChanged(bus, input.project_id, input.chat_id);
}

/** В ленте чата уже есть карточка подтверждения этого ключа. */
function hasConfirmCard(db: DatabaseSync, chatId: number, keyId: number): boolean {
  return (
    db
      .prepare(
        "SELECT 1 FROM chat_messages WHERE chat_id = ? AND kind = 'card' " +
          "AND json_extract(text, '$.type') = 'confirm' AND json_extract(text, '$.key_id') = ? LIMIT 1",
      )
      .get(chatId, keyId) !== undefined
  );
}

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

const textResult = (text: string, isError = false): ToolResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError: true } : {}),
});

/** Выполняет инструмент с уже проверенными аргументами: запрос к REST API сервиса от имени владельца. */
export async function runTool(app: FastifyInstance, token: string, tool: McpTool, args: unknown): Promise<ToolResult> {
  const call = tool.call(args);
  // inject с обратным вызовом отправляет запрос сразу, внутри вызова: без него light-my-request шлёт его лениво,
  // на await, и метка actor = "mcp" из audit.mcpApp (AsyncLocalStorage) может потеряться
  const res = await new Promise<Awaited<ReturnType<FastifyInstance["inject"]>>>((resolve, reject) => {
    app.inject(
      {
        method: call.method,
        url: call.url,
        headers: { authorization: `Bearer ${token}` },
        ...(call.body !== undefined ? { payload: call.body as object } : {}),
      },
      (err, r) => (err || !r ? reject(err ?? new Error("нет ответа")) : resolve(r)),
    );
  });
  const isText = !String(res.headers["content-type"] ?? "").includes("json");
  let body: unknown = res.body;
  if (!isText && res.body !== "") body = JSON.parse(res.body);
  if (res.statusCode >= 400) {
    const e = body as { error?: string; message?: string };
    const text = typeof e === "object" && e?.message ? `${e.error}: ${e.message}` : `HTTP ${res.statusCode}: ${res.body}`;
    return textResult(text, true);
  }
  if (isText) return textResult(String(body));
  const out = tool.shape ? tool.shape(body) : body;
  return textResult(JSON.stringify(out, null, 2));
}

/** Тот же инструмент, но запрос с условием ?if_status=draft: маршрут запишет, только если задача ещё черновик. */
function ifDraft(tool: McpTool): McpTool {
  return {
    ...tool,
    call: (a) => {
      const c = tool.call(a);
      return { ...c, url: `${c.url}${c.url.includes("?") ? "&" : "?"}if_status=draft` };
    },
  };
}

export function registerMcp(
  app: FastifyInstance,
  opts: { token: string; version: string; db: DatabaseSync; bus: EventBus },
): void {
  const byName = new Map<string, McpTool>(MCP_TOOLS.map((t) => [t.name, t]));
  const toolList = MCP_TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: inputJsonSchema(t),
  }));

  async function callTool(params: any, who: McpPrincipal): Promise<ToolResult> {
    const tool = byName.get(String(params?.name));
    if (!tool) return textResult(`Нет инструмента ${String(params?.name)}`, true);
    const parsed = tool.input.safeParse(params?.arguments ?? {});
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "аргументы"}: ${i.message}`).join("; ");
      return textResult(`Неверные аргументы: ${msg}`, true);
    }
    const key = who.key;
    if (key && who.chat) return callChatTool(tool, parsed.data as Record<string, unknown>, key, who.chat);
    if (key) {
      const need = callLevel(tool.name, parsed.data);
      if (MCP_LEVEL_RANK[need] > MCP_LEVEL_RANK[key.level]) {
        const why = need === toolLevel(tool.name) ? "" : " (из-за поля check — это команда оболочки)";
        return textResult(
          `Нет прав: ключ «${key.name}» уровня ${key.level}, а ${tool.name} требует уровня ${need}${why}. ` +
            "Попросите владельца выдать ключ с нужным уровнем.",
          true,
        );
      }
      if (need === "manage" && key.mode === "ask") {
        const req = createMcpRequest(opts.db, { key, tool: tool.name, args: parsed.data as Record<string, unknown> });
        return textResult(
          `Отправлено владельцу на подтверждение, id ${req.id}. Действие ${tool.name} выполнится, когда владелец ` +
            "нажмёт «Разрешить» в «Ждёт меня»; повторять вызов не нужно.",
        );
      }
    }
    return runTool(app, opts.token, tool, parsed.data);
  }

  /** Вызов ключом хода чата: только проект чата, правила chat-scope; дорогое — запросом владельцу, одна карточка на ключ. */
  async function callChatTool(
    tool: McpTool,
    input: Record<string, unknown>,
    key: McpKey,
    chat: { project_id: number; chat_id: number },
  ): Promise<ToolResult> {
    let rule = chatRule(tool.name, input);
    if (rule === "deny") return textResult(`Нет прав: ${tool.name} недоступен из чата; ${chatProjectOnly(chat.project_id)}.`, true);
    if (callProject(input) !== chat.project_id) return textResult(`Нет прав: ${chatProjectOnly(chat.project_id)}.`, true);
    const args = chatArgs(tool.name, input);
    const own = rule === "own";
    if (rule === "own" || rule === "linked") {
      const id = typeof args.task_id === "string" ? args.task_id : null;
      const linked = id !== null && chatsForTask(opts.db, chat.project_id, id).includes(chat.chat_id);
      const row = linked ? (opts.db.prepare("SELECT status FROM tasks WHERE project_id = ? AND id = ?").get(chat.project_id, id) as { status?: unknown } | undefined) : undefined;
      rule = taskRule(rule, { linked, status: typeof row?.status === "string" ? row.status : undefined });
    }
    if (rule === "ask") {
      const req = createMcpRequest(opts.db, { key, tool: tool.name, args, chat });
      // Карточку ищем в ленте, а не по прошлым запросам: если её отправка упала, следующий запрос ключа её догонит.
      // Сбой карточки вызов не валит — запрос записан и виден владельцу в «Ждёт меня»; повтор вызова дал бы дубль.
      let cardNote = "";
      try {
        if (!hasConfirmCard(opts.db, chat.chat_id, key.id)) {
          postCard(opts.db, opts.bus, { ...chat, card: { type: "confirm", key_id: key.id } });
        }
      } catch (err) {
        cardNote = ` Карточка в чате не показана (${String(err)}), запрос виден владельцу в «Ждёт меня».`;
      }
      try {
        cardsChanged(opts.bus, chat.project_id, chat.chat_id);
      } catch {
        /* запрос записан, карточка в ленте; сбой шины не делает вызов ошибкой — повтор дал бы дубль запроса */
      }
      return textResult(
        `Отправлено владельцу на подтверждение, id ${req.id}. Действие ${tool.name} выполнится, когда владелец ` +
          "нажмёт «Разрешить» в карточке подтверждения в чате; повторять вызов не нужно." +
          cardNote,
      );
    }
    // own: статус draft выше прочитан до inject, а запись — после async-хуков сервиса. Маршрут ещё раз проверит
    // статус синхронно перед записью (?if_status=draft, api/tasks.ts): выпущенную за это время задачу модель не правит.
    const res = await runTool(app, opts.token, own ? ifDraft(tool) : tool, args);
    if (own && res.isError && res.content.some((c) => c.text.startsWith("conflict:"))) {
      return textResult(
        `${res.content.map((c) => c.text).join("\n")}\nЗадачу уже выпустили из черновика: ${tool.name} не выполнен. ` +
          "Повторите вызов — он уйдёт владельцу на подтверждение карточкой.",
        true,
      );
    }
    if (tool.name === "create_task" && !res.isError && typeof args.id === "string") {
      // Задача уже создана: сбой связи не превращает вызов в ошибку, иначе модель повторит create_task с конфликтом id.
      try {
        linkChatTask(opts.db, opts.bus, { ...chat, task_id: args.id });
      } catch (err) {
        return textResult(
          `${res.content.map((c) => c.text).join("\n")}\nЗадача создана, но не связана с чатом: ${String(err)}. ` +
            "Повторять create_task не нужно.",
        );
      }
    }
    return res;
  }

  async function handle(msg: RpcRequest, who: McpPrincipal): Promise<unknown | undefined> {
    const id = msg.id ?? null;
    const isNotification = msg.id === undefined;
    if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return isNotification ? undefined : rpcError(id, -32600, "Invalid Request");
    }
    if (isNotification) return undefined; // notifications/initialized, cancelled… — ответа не требуют
    switch (msg.method) {
      case "initialize": {
        const asked = String(msg.params?.protocolVersion ?? "");
        return rpcResult(id, {
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "sheberhana", title: "sheberhana", version: opts.version },
          instructions: who.chat
            ? `Ключ чата: ${chatProjectOnly(who.chat.project_id)}. Задачи создаются черновиками; запуск, очередь, ответы ` +
              "исполнителям и другие решения владельца уходят ему на подтверждение карточкой в чате."
            : who.key
              ? INSTRUCTIONS
              : `${LEGACY_WARNING} ${INSTRUCTIONS}`,
        });
      }
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, { tools: toolList });
      case "tools/call":
        try {
          return rpcResult(id, await callTool(msg.params, who));
        } catch (err) {
          return rpcResult(id, { content: [{ type: "text", text: `Ошибка: ${String(err)}` }], isError: true });
        }
      case "resources/list":
        return rpcResult(id, { resources: [] });
      case "prompts/list":
        return rpcResult(id, { prompts: [] });
      default:
        return rpcError(id, -32601, `Method not found: ${msg.method}`);
    }
  }

  app.post("/mcp", async (req, reply) => {
    const who = mcpPrincipal(opts.db, req.headers.authorization, opts.token);
    if (!who) {
      const err: ApiError = { error: "unauthorized", message: "нужен локальный токен или ключ MCP" };
      return reply.code(401).send(err);
    }
    if (who.key) touchMcpKey(opts.db, who.key.id);
    const body = req.body as RpcRequest | RpcRequest[] | undefined;
    if (body === undefined || body === null || typeof body !== "object") {
      return reply.code(400).send(rpcError(null, -32700, "Parse error"));
    }
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => handle(m, who)))).filter((x) => x !== undefined);
      if (out.length === 0) return reply.code(202).send();
      return out;
    }
    const out = await handle(body, who);
    if (out === undefined) return reply.code(202).send();
    return out;
  });

  // сервер не шлёт сообщений сам (нет SSE-потока) и не держит сессий
  const notAllowed = async (_req: unknown, reply: any) =>
    reply.code(405).header("allow", "POST").send(rpcError(null, -32000, "Method not allowed"));
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);
}
