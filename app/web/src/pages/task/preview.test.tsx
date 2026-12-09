import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Preview } from "@sheberhana/shared";
import { json, mockApi, renderAt, sent } from "../../test/helpers.tsx";
import { project, task } from "../../test/fixtures.ts";
import { shotPairs } from "./PreviewPanel.tsx";

const ID = "SPR-1-WEB-ADD_X";
const URL_ = `/p/1/tasks/${ID}?tab=preview`;
const API = `/api/projects/1/tasks/${ID}`;
const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

// правая панель скрыта: у задачи в работе в ней «Терминал» со своей кнопкой «Остановить»
beforeEach(() => {
  localStorage.setItem("sheberhana.task-side.hidden", "1");
});

afterEach(() => {
  localStorage.clear();
  cleanup();
  vi.unstubAllGlobals();
});

const withPreview = project({ preview: { command: "npm run dev -- --port {port}" } });

function prev(over: Partial<Preview> = {}): Preview {
  return {
    task_id: ID,
    status: "ready",
    url: "http://localhost:4400/projects",
    port: 4400,
    started: "2026-11-30T10:00:00Z",
    log: [],
    ...over,
  };
}

const notRunning = () => json({ error: "not_found", message: "Предпросмотр не запущен" }, 404);

function api(over: Record<string, unknown> = {}, p = withPreview) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [p],
    [`GET ${API}`]: { ...task({ id: ID, status: "work" }), body: "# Цель\n\nX", events: [] },
    "GET /api/projects/1/tasks": [],
    [`GET ${API}/files`]: [],
    ...over,
  });
}

test("вкладки «Предпросмотр» нет без preview у проекта", async () => {
  api({}, project());
  renderAt(URL_);
  await screen.findByRole("tab", { name: "Описание" });
  expect(screen.queryByRole("tab", { name: "Предпросмотр" })).toBeNull();
});

test("запуск → статус «запускается» → «готов» и ссылка «Открыть»", async () => {
  let state: Preview | null = null;
  const { calls } = api({
    [`GET ${API}/preview`]: () => (state ? json(state) : notRunning()),
    [`POST ${API}/preview`]: () => {
      state = prev({ status: "starting" });
      return json(state);
    },
  });
  renderAt(URL_);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Запустить" }));
  expect(await screen.findByText("запускается")).toBeTruthy();
  expect(sent(calls, "POST", `${API}/preview`)).toHaveLength(1);
  expect(screen.queryByRole("link", { name: /Открыть/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Остановить" })).toBeTruthy();
});

test("готовый предпросмотр: ссылка в новой вкладке, iframe, остановка", async () => {
  let state: Preview | null = prev();
  const { calls } = api({
    [`GET ${API}/preview`]: () => (state ? json(state) : notRunning()),
    [`DELETE ${API}/preview`]: () => {
      state = null;
      return json({ stopped: true });
    },
  });
  renderAt(URL_);
  const link = await screen.findByRole("link", { name: /Открыть/ });
  expect(link.getAttribute("href")).toBe("http://localhost:4400/projects");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(screen.getByTitle("Предпросмотр задачи").getAttribute("src")).toBe("http://localhost:4400/projects");
  await userEvent.setup().click(screen.getByRole("button", { name: "Остановить" }));
  await waitFor(() => expect(sent(calls, "DELETE", `${API}/preview`)).toHaveLength(1));
  expect(await screen.findByRole("button", { name: "Запустить" })).toBeTruthy();
});

test("ошибка запуска показывает хвост вывода", async () => {
  api({
    [`GET ${API}/preview`]: prev({ status: "failed", error: "код выхода 1", log: ["vite: порт занят", "ELIFECYCLE"] }),
  });
  renderAt(URL_);
  expect(await screen.findByText("ошибка")).toBeTruthy();
  expect(screen.getByText("код выхода 1")).toBeTruthy();
  const out = screen.getByLabelText("Вывод сервера");
  expect(out.textContent).toContain("vite: порт занят");
  expect(out.textContent).toContain("ELIFECYCLE");
  expect(screen.queryByTitle("Предпросмотр задачи")).toBeNull();
});

test("пары снимков отрисованы, нажатие открывает снимок во весь экран", async () => {
  const f = (name: string) => ({ name, size: 10, type: "image/png", url: `${API}/files/${encodeURIComponent(name)}` });
  api({
    [`GET ${API}/preview`]: notRunning,
    [`GET ${API}/files`]: [
      f("снимок-01-projects-до.png"),
      f("снимок-01-projects-после.png"),
      f("снимок-02-root-после.png"),
      f("заметка.txt"),
    ],
  });
  renderAt(URL_);
  const first = await screen.findByRole("listitem", { name: "Страница /projects" });
  expect(within(first).getByAltText("Было: /projects")).toBeTruthy();
  expect(within(first).getByAltText("Стало: /projects")).toBeTruthy();
  const second = screen.getByRole("listitem", { name: "Страница /" });
  expect(within(second).getByText("Было: снимка нет")).toBeTruthy();
  await userEvent.setup().click(within(first).getByRole("button", { name: /Стало: \/projects/ }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByAltText("снимок-01-projects-после.png")).toBeTruthy();
});

test("без снимков — пустое состояние", async () => {
  api({ [`GET ${API}/preview`]: notRunning });
  renderAt(URL_);
  expect(await screen.findByText("Снимков пока нет.")).toBeTruthy();
});

test("shotPairs группирует по номеру страницы", () => {
  const f = (name: string) => ({ name, size: 1, type: "image/png", url: "/" + name });
  const pairs = shotPairs([f("снимок-01-a-после.png"), f("снимок-01-a-до.png"), f("x.png")]);
  expect(pairs).toHaveLength(1);
  expect(pairs[0]?.before?.name).toBe("снимок-01-a-до.png");
  expect(pairs[0]?.after?.name).toBe("снимок-01-a-после.png");
});
