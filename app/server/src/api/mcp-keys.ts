import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import { z } from "zod";
import {
  CreateMcpKeySchema,
  McpKeyCreatedSchema,
  McpKeySchema,
  McpRequestSchema,
  McpRequestStatusSchema,
  UpdateMcpKeySchema,
} from "@sheberhana/shared";
import type { McpRequest } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { createMcpKey, deleteMcpKey, listMcpKeys, listMcpRequests, updateMcpKey } from "../db/mcp-keys.ts";
import { approveMcpRequest, rejectMcpRequest } from "../mcp/approve.ts";
import { parseBody } from "./errors.ts";
import { actorOf } from "./users.ts";

// Личные ключи MCP и запросы внешних ИИ на подтверждение. Маршруты /api/* пускают только токен или куку
// владельца (хук авторизации app.ts): личный ключ MCP действует лишь на /mcp.
// Аргументы и результат запросов — данные машины (check — команда оболочки, вывод инструмента): их видит только
// владелец по токену или куке сайта (явное разрешение через actorOf); телефону (GET /api/mcp-requests ему открыт)
// и любому другому актору — args {} и result "", id, инструмент и статус остаются для «Разрешить»/«Отклонить».
// POST …/approve и …/reject (их ответ тоже с args и result) телефону закрыты PHONE_WRITE_ALLOW, участникам — USER_ROUTES.

/** Запрос без данных машины: args — {}, result — "". */
export function hideRequestDetails(r: McpRequest): McpRequest {
  return { ...r, args: {}, result: "" };
}

function num(raw: string, what: string): number {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `${what} ${raw} не найден`);
  return id;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, token } = ctx;

  app.get("/api/mcp-keys", async () => z.array(McpKeySchema).parse(listMcpKeys(db)));

  app.post("/api/mcp-keys", async (req, reply) => {
    const input = parseBody(CreateMcpKeySchema, req.body ?? {});
    reply.code(201);
    return McpKeyCreatedSchema.parse(createMcpKey(db, input));
  });

  app.patch<{ Params: { id: string } }>("/api/mcp-keys/:id", async (req) => {
    const id = num(req.params.id, "Ключ MCP");
    const patch = parseBody(UpdateMcpKeySchema, req.body ?? {});
    const key = updateMcpKey(db, id, patch);
    if (!key) throw new BoardError("not_found", `Ключ MCP ${id} не найден`);
    return McpKeySchema.parse(key);
  });

  app.delete<{ Params: { id: string } }>("/api/mcp-keys/:id", async (req) => {
    const id = num(req.params.id, "Ключ MCP");
    if (!deleteMcpKey(db, id)) throw new BoardError("not_found", `Ключ MCP ${id} не найден`);
    return { ok: true };
  });

  app.get<{ Querystring: { status?: string } }>("/api/mcp-requests", async (req) => {
    const raw = req.query.status;
    let status: z.infer<typeof McpRequestStatusSchema> | undefined;
    if (raw !== undefined && raw !== "") {
      const s = McpRequestStatusSchema.safeParse(raw);
      if (!s.success) throw new BoardError("bad_request", `status: pending, approved, rejected или failed, а не «${raw}»`);
      status = s.data;
    }
    const list = z.array(McpRequestSchema).parse(listMcpRequests(db, status));
    return actorOf(req, db).kind === "owner" ? list : list.map(hideRequestDetails);
  });

  // через mcpApp: в журнале действие — от внешнего ИИ (actor mcp), а не от владельца
  const deps = { db, token, app: ctx.mcpApp ?? app, bus: ctx.bus };

  // «Разрешить»: сервис сам выполняет действие от имени владельца; ответ инструмента — в result
  app.post<{ Params: { id: string } }>("/api/mcp-requests/:id/approve", async (req) => {
    const id = num(req.params.id, "Запрос MCP");
    return McpRequestSchema.parse(await approveMcpRequest(deps, id));
  });

  app.post<{ Params: { id: string } }>("/api/mcp-requests/:id/reject", async (req) => {
    const id = num(req.params.id, "Запрос MCP");
    return McpRequestSchema.parse(rejectMcpRequest(deps, id));
  });
}
