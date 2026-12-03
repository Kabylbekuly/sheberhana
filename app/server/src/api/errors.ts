import type { FastifyInstance } from "fastify";
import type { ZodType } from "zod";
import type { ApiError } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";

const STATUS: Record<string, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
};

export function httpError(err: unknown): { status: number; body: ApiError } {
  const code = err instanceof Error ? (err as { code?: unknown }).code : undefined;
  if (err instanceof BoardError || code === "conflict") {
    const c = String(code);
    return { status: STATUS[c] ?? 500, body: { error: c, message: (err as Error).message } };
  }
  const fastifyStatus = (err as { statusCode?: unknown } | null)?.statusCode;
  if (fastifyStatus === 400) {
    return { status: 400, body: { error: "bad_request", message: "некорректный запрос" } };
  }
  return { status: 500, body: { error: "internal", message: "внутренняя ошибка" } };
}

export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err, req, reply) => {
    const { status, body } = httpError(err);
    if (status === 500) req.log.error(err);
    reply.code(status).send(body);
  });
}

export function parseBody<T>(schema: ZodType<T>, data: unknown): T {
  const res = schema.safeParse(data);
  if (res.success) return res.data;
  const fields = res.error.issues
    .map((i) => `${i.path.length > 0 ? i.path.join(".") : "тело"}: ${i.message}`)
    .join("; ");
  throw new BoardError("bad_request", `Неверные поля — ${fields}`);
}
