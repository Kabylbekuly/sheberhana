/**
 * Общая часть клиента сервиса: запрос, разбор ответа, ошибки и адреса. Вызовы и ключи запросов лежат
 * в файлах областей рядом (`tasks.ts`, `kb.ts`, …) — новый вызов добавляется туда, этот файл правят редко.
 */
import { ApiErrorSchema } from "@sheberhana/shared";

/** Имя, от которого человек действует в журнале и в take/approve/reject (SPR-4-WEB-DECIDE_OWNER_ACTIONS). */
export const ME = "owner";

/** Ошибка ответа сервиса: `status` — код HTTP, `code` — поле `error` из тела. */
export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** Схема ответа: подходит любая zod-схема (`parse`). */
export interface Parser<T> {
  parse(data: unknown): T;
}

export async function failure(res: Response): Promise<ApiError> {
  let code = "http_" + res.status;
  let message = `код ответа ${res.status}`;
  try {
    const parsed = ApiErrorSchema.safeParse(await res.json());
    if (parsed.success) {
      code = parsed.data.error;
      message = parsed.data.message;
    }
  } catch {
    // тело не JSON — остаётся код ответа
  }
  return new ApiError(res.status, code, message);
}

/** JSON-запрос к сервису; ответ проверяется схемой, ошибка — `ApiError`. */
export async function request<T>(schema: Parser<T>, method: string, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  if (!res.ok) throw await failure(res);
  return schema.parse(await res.json());
}

/** Запрос без тела в ответе (204); ошибка — `ApiError`. */
export async function requestEmpty(method: string, url: string): Promise<void> {
  const res = await fetch(url, { method });
  if (!res.ok) throw await failure(res);
}

/** GET с текстовым ответом (логи). */
export async function requestText(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw await failure(res);
  return res.text();
}

export const list = <T>(item: Parser<T>): Parser<T[]> => ({
  parse(data) {
    if (!Array.isArray(data)) throw new Error("ожидался массив");
    return data.map((x) => item.parse(x));
  },
});

export const obj = <T>(fields: { [K in keyof T]: Parser<T[K]> }): Parser<T> => ({
  parse(data) {
    if (typeof data !== "object" || data === null) throw new Error("ожидался объект");
    const out = {} as T;
    for (const k of Object.keys(fields) as (keyof T)[]) out[k] = fields[k].parse((data as Record<keyof T, unknown>)[k]);
    return out;
  },
});

export const strings: Parser<string[]> = list({
  parse(x) {
    if (typeof x !== "string") throw new Error("ожидалась строка");
    return x;
  },
});

export const enc = encodeURIComponent;
/** Адрес проекта. */
export const P = (pid: number) => `/api/projects/${pid}`;
/** Адрес задачи проекта. */
export const T = (pid: number, id: string) => `${P(pid)}/tasks/${enc(id)}`;
/** Адрес плана проекта. */
export const PL = (pid: number, id: number) => `${P(pid)}/plans/${id}`;
