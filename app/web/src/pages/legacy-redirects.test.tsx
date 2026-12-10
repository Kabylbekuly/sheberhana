import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryRouter } from "react-router";
import type { RouteObject } from "react-router";
import { PAGES } from "../layout/pages.ts";
import { json, mockApi, newClient } from "../test/helpers.tsx";
import { IdeaChatRedirect, IdeasToProject, ToDocs, ToProject, ToWaiting } from "./legacy-redirects.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Перенесённый чат: нужны только id, проект и признак архива. */
const chat = (id: number, over: Record<string, unknown>) => ({
  id,
  project_id: 1,
  title: "перенесённый",
  agent_id: null,
  archived: false,
  created: "2026-12-03 10:00:00",
  updated: "2026-12-03 10:00:00",
  agent_name: null,
  engine: null,
  model: null,
  spent_usd: 0,
  ...over,
});

const REDIRECTS = new Set<unknown>([ToProject, ToDocs, ToWaiting, IdeasToProject, IdeaChatRedirect]);

/**
 * Настоящий реестр PAGES: перенаправления работают как есть, остальные страницы (назначения) заменены пустышкой,
 * чтобы не ходить в API. Так видно, что у каждого старого адреса есть маршрут (не 404) и куда он ведёт.
 */
function routesOfRegistry(): RouteObject[] {
  const stub = <div data-testid="stub" />;
  return PAGES.map((p) => {
    const redirect = typeof p.element === "object" && p.element !== null && "type" in p.element && REDIRECTS.has(p.element.type);
    const element = redirect || p.path === "p/:pid/history" ? p.element : stub;
    return p.path === "" ? { index: true, element } : { path: p.path, element };
  }).concat([{ path: "*", element: <div data-testid="not-found" /> }]);
}

/** Открыть адрес; вернуть роутер и список всех адресов, по которым прошла навигация. */
function open(url: string) {
  const router = createMemoryRouter(routesOfRegistry(), { initialEntries: [url] });
  const seen: string[] = [];
  router.subscribe((s) => seen.push(s.location.pathname + s.location.search));
  render(
    <QueryClientProvider client={newClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, seen };
}

const at = (router: ReturnType<typeof open>["router"]) => router.state.location.pathname + router.state.location.search;

test.each([
  ["/ideas", "/"],
  ["/ideas/orchestra:6", "/"],
  ["/ideas?project=1", "/p/1"],
  ["/ideas/orchestra:6?project=1", "/p/1"],
  ["/ideas?project=abc", "/"],
  ["/p/1/chat", "/p/1"],
  ["/p/1/chat/report", "/p/1"],
  ["/p/1/room/3", "/p/1"],
  ["/p/1/overview", "/p/1"],
  ["/p/1/history", "/p/1"],
  ["/p/1/day", "/p/1"],
  ["/p/1/day/2026-12-01", "/p/1"],
  ["/p/1/plans", "/p/1"],
  ["/p/1/orchestras", "/p/1"],
  ["/p/1/chats", "/p/1"],
  ["/today", "/"],
  ["/today/2026-12-01", "/"],
  ["/p/1/kb/graph", "/p/1/docs"],
])("старый адрес %s → %s без 404", async (from, to) => {
  const { router, seen } = open(from);
  await waitFor(() => expect(at(router)).toBe(to));
  expect(seen.at(-1)).toBe(to);
  // конечная страница — маршрут реестра, не «не найдено»; цикла нет: адрес не повторяется
  expect(document.querySelector("[data-testid=not-found]")).toBeNull();
  expect(new Set(seen).size).toBe(seen.length);
  // replace: «Назад» не возвращает на старый адрес
  expect(router.state.historyAction).toBe("REPLACE");
});

test("/p/1/history идёт через overview на доску без цикла", async () => {
  const { router, seen } = open("/p/1/history");
  await waitFor(() => expect(at(router)).toBe("/p/1"));
  expect(seen).toEqual(["/p/1/overview?tab=history", "/p/1"]);
});

test("/p/1/chats/:ideaId → найденный чат, источник ищется в этом же проекте (в том числе архивный чат)", async () => {
  const { calls } = mockApi({
    "GET /api/projects/1/chats": [chat(9, { project_id: 1, archived: true })],
  });
  const { router, seen } = open("/p/1/chats/4");
  await waitFor(() => expect(at(router)).toBe("/p/1/c/9"));
  expect(calls.map((c) => c.url)).toEqual(["/api/projects/1/chats?source=idea%3A4"]);
  expect(seen.at(-1)).toBe("/p/1/c/9");
  expect(router.state.historyAction).toBe("REPLACE");
});

test("/p/1/chats/:ideaId без найденного чата → /p/1", async () => {
  const { calls } = mockApi({ "GET /api/projects/1/chats": [] });
  const { router } = open("/p/1/chats/4");
  await waitFor(() => expect(at(router)).toBe("/p/1"));
  expect(calls).toHaveLength(1);
});

test("/p/1/chats/:ideaId при ошибке запроса → /p/1", async () => {
  mockApi({ "GET /api/projects/1/chats": () => json({ error: "boom", message: "сбой" }, 500) });
  const { router } = open("/p/1/chats/4");
  await waitFor(() => expect(at(router)).toBe("/p/1"));
});

test("/p/1/chats/:ideaId: сеть бросила исключение → /p/1", async () => {
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("сеть"); }));
  const { router } = open("/p/1/chats/4");
  await waitFor(() => expect(at(router)).toBe("/p/1"));
});
