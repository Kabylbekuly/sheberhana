import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Idea, OrchestraDetail } from "@sheberhana/shared";
import { FakeSocket, json, mockApi } from "../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../test/legacy-pages.tsx";
import {
  orchestra,
  orchestraBuild,
  orchestraDetail,
  orchestraMessage,
  orchestraRole,
  project,
} from "../../test/fixtures.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const BASE = {
  "GET /api/health": HEALTH,
  "GET /api/projects": [project({ id: 1, name: "alpha" })],
  "GET /api/projects/1": project({ id: 1, name: "alpha" }),
  "GET /api/agents": [],
  "GET /api/ideas": [idea()],
};

/** Запись идеи чата №12 из `GET /api/ideas`. */
function idea(over: Partial<Idea> = {}): Idea {
  return {
    key: "orchestra:12",
    project_id: 1,
    project_name: "alpha",
    title: "Сделать вход по коду из письма",
    stage: "discuss",
    waiting: null,
    last: null,
    outcome: null,
    roles: [],
    cost_total: 0,
    tasks_total: 0,
    tasks_merged: 0,
    links: { chat: 12, orchestra: null, plan: null, main_task: null },
    updated: "2026-11-29 10:00:00",
    ...over,
  };
}
const IDEA = "Сделать вход по коду из письма";
const SUMMARY = "## Суть\nВход по коду.\n\n## За\nНет паролей.\n\n## Против\nЗависимость от почты.\n\n## Вывод\nСтоит делать.";

beforeEach(() => {
  FakeSocket.reset();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Деталь чата идеи №12. */
function ideaDetail(over: Partial<OrchestraDetail> = {}, status: "running" | "summary" = "running"): OrchestraDetail {
  return orchestraDetail({
    orchestra: orchestra({ id: 12, kind: "idea", goal: IDEA, status }),
    build: orchestraBuild({ id: 41, orchestra_id: 12, summary: status === "summary" ? SUMMARY : "" }),
    roles: [
      orchestraRole({ id: 51, build_id: 41, key: "analyst", title: "Аналитик", phase: "need" }),
      orchestraRole({ id: 52, build_id: 41, key: "skeptic", title: "Скептик", phase: "need", agent_id: 4 }),
    ],
    messages: [
      orchestraMessage({ id: 61, build_id: 41, author: "skeptic", text: "А если почта не придёт?", round: 1 }),
    ],
    stage: status === "summary" ? "summary" : "need",
    spent: {},
    spent_total: 0,
    ...over,
  });
}

// --- страница чата

test("чат: этапы «Команда · Обсуждение · Итог», команда и чат, без колонок плана, роя и отчёта", async () => {
  mockApi({ ...BASE, "GET /api/orchestras/12": ideaDetail() });
  renderAt("/p/1/chats/12");
  await screen.findByRole("toolbar", { name: "Действия чата" });
  expect(screen.getByRole("heading", { level: 1, name: "Чат №12" })).toBeTruthy();
  expect(screen.getByText(IDEA)).toBeTruthy();

  const stages = within(screen.getByRole("list", { name: "Этапы чата" })).getAllByRole("listitem");
  expect(stages.map((s) => s.dataset.stage)).toEqual(["team", "need", "summary"]);
  expect(stages.map((s) => s.dataset.state)).toEqual(["done", "current", "next"]);
  expect(stages.map((s) => s.textContent)).toEqual(["1. Команда (пройден)", "2. Обсуждение", "3. Итог"]);

  for (const name of ["Команда", "Чат"]) expect(screen.getByRole("heading", { level: 2, name })).toBeTruthy();
  expect(screen.queryByRole("heading", { level: 2, name: "Итог" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Запустить рой" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Пересобрать чат" })).toBeNull();
  expect(screen.queryByLabelText("Автопилот роя")).toBeNull();
  expect(screen.queryByText("Итог идеи")).toBeNull();
  expect(screen.getByRole("log", { name: "Сообщения чата" })).toBeTruthy();
});

test("чат: ошибка загрузки и «не найден»", async () => {
  mockApi({ ...BASE, "GET /api/orchestras/12": () => json({ error: "boom", message: "сломалось" }, 500) });
  const first = renderAt("/p/1/chats/12");
  expect(await screen.findByText("Чат не загрузился")).toBeTruthy();
  first.unmount();

  mockApi({ ...BASE, "GET /api/orchestras/12": () => json({ error: "not_found", message: "нет" }, 404) });
  renderAt("/p/1/chats/12");
  expect(await screen.findByRole("heading", { level: 1, name: "Чат не найден" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "К списку чатов" }).getAttribute("href")).toBe("/p/1/chats");
});

test("обычный оркестр по адресу чата открывается в своём разделе", async () => {
  mockApi({ ...BASE, "GET /api/orchestras/7": orchestraDetail() });
  const { router } = renderAt("/p/1/chats/7");
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/orchestras/7"));
});

test("чат идеи по адресу оркестра открывается в «Чатах»", async () => {
  mockApi({ ...BASE, "GET /api/orchestras/12": ideaDetail() });
  const { router } = renderAt("/p/1/orchestras/12");
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/chats/12"));
});

// --- итог идеи

test("итог: разделы итога, «Продолжить обсуждение» шлёт rebuild «continue»", async () => {
  const user = userEvent.setup();
  let continued = false;
  const { calls } = mockApi({
    ...BASE,
    "GET /api/orchestras/12": () => json(ideaDetail({}, continued ? "running" : "summary")),
    "POST /api/orchestras/12/rebuild": () => {
      continued = true;
      return json(ideaDetail({}, "running"));
    },
  });
  renderAt("/p/1/chats/12");
  const section = await screen.findByRole("region", { name: "Итог идеи" });
  for (const h of ["Суть", "За", "Против", "Вывод"]) {
    expect(within(section).getByRole("heading", { name: h })).toBeTruthy();
  }
  expect(within(section).getByText("Нет паролей.")).toBeTruthy();

  await user.type(within(section).getByLabelText(/Что уточнить/), "Учтите вход по телефону");
  await user.click(within(section).getByRole("button", { name: "Продолжить обсуждение" }));
  await waitFor(() => expect(calls.some((c) => c.url === "/api/orchestras/12/rebuild")).toBe(true));
  expect(calls.find((c) => c.url === "/api/orchestras/12/rebuild")?.body).toEqual({
    mode: "continue",
    text: "Учтите вход по телефону",
  });
  // чат снова идёт: итоговых действий больше нет
  await waitFor(() => expect(screen.queryByRole("button", { name: "Продолжить обсуждение" })).toBeNull());
});

test("«Передать в оркестр»: цель по умолчанию — идея, запрос без goal и переход на новый оркестр", async () => {
  const user = userEvent.setup();
  const { calls } = mockApi({
    ...BASE,
    "GET /api/orchestras/12": ideaDetail({}, "summary"),
    "POST /api/orchestras/12/to-orchestra": () => json(orchestra({ id: 20, kind: "build", source_id: 12 })),
    "GET /api/orchestras/20": () => json({ error: "x", message: "не важно" }, 404),
  });
  const { router } = renderAt("/p/1/chats/12");
  const goal = (await screen.findByLabelText(/Цель оркестра/)) as HTMLTextAreaElement;
  expect(goal.value).toBe(IDEA);
  await user.click(screen.getByRole("button", { name: "Передать в оркестр" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/orchestras/20"));
  expect(calls.find((c) => c.url === "/api/orchestras/12/to-orchestra")?.body).toEqual({});
});

test("«Передать в оркестр» с изменённой целью шлёт goal", async () => {
  const user = userEvent.setup();
  const { calls } = mockApi({
    ...BASE,
    "GET /api/orchestras/12": ideaDetail({}, "summary"),
    "POST /api/orchestras/12/to-orchestra": () => json(orchestra({ id: 20, kind: "build", source_id: 12 })),
    "GET /api/orchestras/20": () => json({ error: "x", message: "не важно" }, 404),
  });
  renderAt("/p/1/chats/12");
  const goal = await screen.findByLabelText(/Цель оркестра/);
  await user.clear(goal);
  await user.type(goal, "Вход по коду, без паролей");
  await user.click(screen.getByRole("button", { name: "Передать в оркестр" }));
  await waitFor(() => expect(calls.some((c) => c.url === "/api/orchestras/12/to-orchestra")).toBe(true));
  expect(calls.find((c) => c.url === "/api/orchestras/12/to-orchestra")?.body).toEqual({
    goal: "Вход по коду, без паролей",
  });
});

test("ошибка передачи показана под полем, остаёмся в чате", async () => {
  const user = userEvent.setup();
  mockApi({
    ...BASE,
    "GET /api/orchestras/12": ideaDetail({}, "summary"),
    "POST /api/orchestras/12/to-orchestra": () => json({ error: "conflict", message: "Итог ещё не готов" }, 409),
  });
  const { router } = renderAt("/p/1/chats/12");
  await user.click(await screen.findByRole("button", { name: "Передать в оркестр" }));
  expect(await screen.findByText("Итог ещё не готов")).toBeTruthy();
  expect(router.state.location.pathname).toBe("/p/1/chats/12");
});

test("после передачи — ссылка «Передано в оркестр №N» вместо формы, по links идеи, без поиска оркестров", async () => {
  const { calls } = mockApi({
    ...BASE,
    "GET /api/orchestras/12": ideaDetail({}, "summary"),
    "GET /api/ideas": [idea({ stage: "tasks", links: { chat: 12, orchestra: 20, plan: null, main_task: null } })],
  });
  renderAt("/p/1/chats/12");
  const link = await screen.findByRole("link", { name: "Передано в оркестр №20" });
  expect(link.getAttribute("href")).toBe("/p/1/orchestras/20");
  expect(screen.queryByRole("button", { name: "Передать в оркестр" })).toBeNull();
  expect(calls.some((c) => c.url.includes("/orchestras?kind="))).toBe(false);
});

test("полоса цепочки: «Передан в оркестр №6 · сбой» со ссылкой → План №9 → задачи 1/3 влиты", async () => {
  mockApi({
    ...BASE,
    "GET /api/orchestras/5": orchestraDetail({
      orchestra: orchestra({ id: 5, kind: "idea", goal: IDEA, status: "summary" }),
      build: orchestraBuild({ id: 41, orchestra_id: 5, summary: SUMMARY }),
      stage: "summary",
    }),
    "GET /api/ideas": [
      idea({
        key: "orchestra:5",
        stage: "failed",
        waiting: { kind: "failed", text: "Рой упал" },
        tasks_total: 3,
        tasks_merged: 1,
        links: { chat: 5, orchestra: 6, plan: 9, main_task: null },
      }),
    ],
  });
  renderAt("/p/1/chats/5");
  const chain = await screen.findByRole("navigation", { name: "Что породил чат" });
  const orch = within(chain).getByRole("link", { name: "Передан в оркестр №6 · сбой" });
  expect(orch.getAttribute("href")).toBe("/p/1/orchestras/6");
  expect(within(chain).getByRole("link", { name: "План №9" }).getAttribute("href")).toBe("/p/1/plans/9");
  expect(within(chain).getByText("задачи 1/3 влиты")).toBeTruthy();
  expect(within(chain).getByRole("link", { name: "Вся цепочка" }).getAttribute("href")).toBe("/ideas/orchestra%3A5");
});

test("чат, который никуда не передан, — без полосы цепочки", async () => {
  mockApi({ ...BASE, "GET /api/orchestras/12": ideaDetail() });
  renderAt("/p/1/chats/12");
  await screen.findByRole("toolbar", { name: "Действия чата" });
  expect(screen.queryByRole("navigation", { name: "Что породил чат" })).toBeNull();
});

