/**
 * Помощники тестов сайта — ими пользуются задачи страниц.
 *
 * mockApi({ "GET /api/projects": [...], "POST /api/projects/1/tasks": (req) => new Response(...) })
 *   Подменяет глобальный `fetch`. Ключ — «МЕТОД путь» (путь с query, если он есть в запросе: `GET /api/usage?by=task`;
 *   ключ без query тоже подходит к запросу с query). Значение — тело ответа (JSON, код 200) или функция
 *   `(req: Request) => Response | Promise<Response>`. Неописанный запрос — ошибка теста (fetch бросает).
 *   Возвращает `{ calls }` — список `{ method, url, body }` всех запросов (body — разобранный JSON или undefined).
 *   Снимается `vi.unstubAllGlobals()` (в afterEach).
 *
 * renderAt(url, { client? }) — отрисовать приложение (`createMemoryRouter(routes)`) на адресе `url` с новым
 *   `QueryClient` (`retry: false`) или переданным. Возвращает результат `render` + `{ router, client }`.
 *
 * FakeSocket — подставной WebSocket для `connectEvents(client, { WebSocketImpl: FakeSocket })`.
 *   `FakeSocket.instances` — все созданные (последний — `FakeSocket.last()`), `FakeSocket.reset()` — очистить.
 *   `open()` — сокет открылся, `emit(event)` — пришло событие (объект → JSON, строка — как есть),
 *   `drop()` — сервер оборвал связь, `close()` — закрыл клиент (`closed` = true).
 */
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryRouter } from "react-router";
import { vi } from "vitest";
import { routes } from "../routes.tsx";

export type MockHandler = unknown | ((req: Request) => Response | Promise<Response>);
export type ApiCall = { method: string; url: string; body: unknown };

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export function mockApi(routes: Record<string, MockHandler>): { calls: ApiCall[] } {
  const calls: ApiCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(new URL(String(input instanceof Request ? input.url : input), "http://localhost"), init);
    const u = new URL(req.url);
    const method = req.method.toUpperCase();
    const text = init?.body === undefined || init.body === null ? "" : String(init.body);
    let body: unknown = undefined;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    calls.push({ method, url: u.pathname + u.search, body });
    const handler =
      routes[`${method} ${u.pathname}${u.search}`] ?? (u.search ? routes[`${method} ${u.pathname}`] : undefined);
    if (handler === undefined) throw new Error(`mockApi: неописанный запрос ${method} ${u.pathname}${u.search}`);
    if (typeof handler === "function") return (handler as (r: Request) => Response | Promise<Response>)(req);
    return json(handler);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls };
}

/** Запросы с этим методом и точным путём (без query): `sent(calls, "POST", "/api/projects/1/tasks")`. */
export function sent(calls: ApiCall[], method: string, path: string): ApiCall[] {
  return calls.filter((c) => c.method === method.toUpperCase() && c.url.split("?")[0] === path);
}

export function newClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

export function renderAt(url: string, opts: { client?: QueryClient } = {}) {
  const client = opts.client ?? newClient();
  const router = createMemoryRouter(routes, { initialEntries: [url] });
  const result = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { ...result, router, client };
}

export class FakeSocket {
  static instances: FakeSocket[] = [];
  static last(): FakeSocket {
    const s = FakeSocket.instances.at(-1);
    if (!s) throw new Error("FakeSocket: сокет ещё не создан");
    return s;
  }
  static reset(): void {
    FakeSocket.instances = [];
  }

  url: string;
  closed = false;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  open(): void {
    this.onopen?.(new Event("open"));
  }

  emit(event: unknown): void {
    const data = typeof event === "string" ? event : JSON.stringify(event);
    this.onmessage?.(new MessageEvent("message", { data }));
  }

  drop(): void {
    this.closed = true;
    this.onclose?.(new CloseEvent("close", { code: 1006 }));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.(new CloseEvent("close", { code: 1000 }));
  }
}
