import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FakeSocket, mockApi, renderAt } from "../../test/helpers.tsx";
import { orchestra, orchestraBuild, orchestraDetail, orchestraMessage } from "../../test/fixtures.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const BASE = { "GET /api/health": HEALTH };

beforeEach(() => FakeSocket.reset());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const idea = (over = {}) => orchestra({ id: 7, project_id: 1, kind: "idea", goal: "Вход по почте", report: "Итог идеи", ...over });

test("читает оригинал: цель, сообщения с авторами, итог и возврат к чату; только GET", async () => {
  const api = mockApi({
    ...BASE,
    "GET /api/orchestras/7": orchestraDetail({
      orchestra: idea(),
      messages: [orchestraMessage({ id: 1, author: "analyst", text: "Нужна почта" }), orchestraMessage({ id: 2, author: "owner", text: "Согласен" })],
    }),
  });
  renderAt("/p/1/idea-source/7");
  expect(await screen.findByText("Вход по почте")).toBeTruthy();
  expect(screen.getByText("Нужна почта")).toBeTruthy();
  expect(screen.getByText("analyst")).toBeTruthy();
  expect(screen.getByText("Итог идеи")).toBeTruthy();
  expect(screen.getByRole("link", { name: "К перенесённому чату" }).getAttribute("href")).toBe("/p/1/chats/7");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(api.calls.filter((c) => c.method !== "GET" || !c.url.startsWith("/api/orchestras")).filter((c) => c.method !== "GET")).toEqual([]);
});

test("переключение сборок: ?build= запрашивает выбранную", async () => {
  const api = mockApi({
    ...BASE,
    "GET /api/orchestras/7": orchestraDetail({
      orchestra: idea(),
      build: orchestraBuild({ number: 2 }),
      builds: [{ number: 1, status: "rebuilt" }, { number: 2, status: "running" }],
      messages: [orchestraMessage({ text: "вторая" })],
    }),
  });
  renderAt("/p/1/idea-source/7");
  await screen.findByText("вторая");
  await userEvent.click(screen.getByRole("link", { name: "Сборка 1" }));
  await waitFor(() => expect(api.calls.some((c) => c.url === "/api/orchestras/7?build=1")).toBe(true));
});

test("чужой проект и не идея — «не найдена», без сообщений", async () => {
  mockApi({ ...BASE, "GET /api/orchestras/7": orchestraDetail({ orchestra: idea({ project_id: 2 }), messages: [orchestraMessage({ text: "секрет" })] }) });
  renderAt("/p/1/idea-source/7");
  expect(await screen.findByText("Исходная идея не найдена")).toBeTruthy();
  expect(screen.queryByText("секрет")).toBeNull();
  cleanup();
  mockApi({ ...BASE, "GET /api/orchestras/7": orchestraDetail({ orchestra: idea({ kind: "build" }) }) });
  renderAt("/p/1/idea-source/7");
  expect(await screen.findByText("Исходная идея не найдена")).toBeTruthy();
});

test("некорректный id не делает запрос; ошибка сервера показывается без повторов", async () => {
  const api = mockApi({ ...BASE });
  renderAt("/p/1/idea-source/abc");
  expect(await screen.findByText("Исходная идея не найдена")).toBeTruthy();
  expect(api.calls.some((c) => c.url.startsWith("/api/orchestras"))).toBe(false);
  cleanup();
  const api2 = mockApi({ ...BASE, "GET /api/orchestras/7": () => new Response(JSON.stringify({ error: "нет" }), { status: 404 }) });
  renderAt("/p/1/idea-source/7");
  await screen.findByRole("link", { name: "К перенесённому чату" });
  expect(api2.calls.filter((c) => c.url.startsWith("/api/orchestras")).length).toBe(1);
});
