import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt } from "../test/helpers.tsx";
import { dashboard, dashboardProject, project } from "../test/fixtures.ts";
import { setLanguageForTests } from "../i18n/index.ts";

vi.mock("../pages/projects/ProjectsPage.tsx", () => ({ ProjectsPage: () => <h2>стр:projects</h2> }));
vi.mock("../pages/projects/ProjectFormPage.tsx", () => ({ ProjectFormPage: () => <h2>стр:project-form</h2> }));
vi.mock("../pages/all-board/AllProjectsBoardPage.tsx", () => ({ AllProjectsBoardPage: () => <h2>стр:all-board</h2> }));
vi.mock("../pages/board/BoardPage.tsx", () => ({ BoardPage: () => <h2>стр:board</h2> }));
vi.mock("../pages/task-form/TaskFormPage.tsx", () => ({ TaskFormPage: () => <h2>стр:task-form</h2> }));
vi.mock("../pages/task/TaskPage.tsx", () => ({ TaskPage: () => <h2>стр:task</h2> }));
vi.mock("../pages/agents/AgentsPage.tsx", () => ({ AgentsPage: () => <h2>стр:agents</h2> }));
vi.mock("../pages/roles/RolesPage.tsx", () => ({ RolesPage: () => <h2>стр:roles</h2> }));
vi.mock("../pages/models/ModelsPage.tsx", () => ({ ModelsPage: () => <h2>стр:models</h2> }));
vi.mock("../pages/agent-builder/AgentListPage.tsx", () => ({ AgentListPage: () => <h2>стр:agent-list</h2> }));
vi.mock("../pages/agent-builder/AgentFormPage.tsx", () => ({ AgentFormPage: () => <h2>стр:agent-form</h2> }));
vi.mock("../pages/agent/AgentPage.tsx", () => ({ AgentPage: () => <h2>стр:agent</h2> }));
vi.mock("../pages/ratings/RatingsPage.tsx", () => ({ RatingsPage: () => <h2>стр:ratings</h2> }));
vi.mock("../pages/usage/UsagePage.tsx", () => ({ UsagePage: () => <h2>стр:usage</h2> }));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const PROJECTS = [
  project({ id: 1, name: "alpha" }),
  project({ id: 2, name: "beta", path: "/work/beta" }),
  project({ id: 3, name: "gamma", path: "/work/gamma", archived: true }),
];

beforeEach(() => {
  localStorage.clear();
});

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLanguageForTests("ru");
});

/** Проекты в дереве меню (после загрузки списка): ссылки верхнего уровня на `/p/<id>`. */
async function names(): Promise<string[]> {
  const nav = screen.getByRole("navigation", { name: "Разделы" });
  // «Подключить новый проект» есть сразу; проекты — после загрузки списка
  await within(nav).findByRole("link", { name: "alpha" });
  return [...nav.querySelectorAll<HTMLAnchorElement>("a")]
    .filter((a) => /^\/p\/\d+$/.test(a.getAttribute("href") ?? "") && !a.closest("[data-sidebar=menu-sub]"))
    .map((a) => [...a.querySelectorAll("span:not([aria-hidden])")].map((s) => s.textContent).join(""));
}

const API = { "GET /api/health": HEALTH, "GET /api/projects": PROJECTS, "GET /api/projects/1/chats": [] };

test("дерево проектов: отключённый проект не виден; переключателя «Проект» нет", async () => {
  mockApi(API);
  renderAt("/p/1");
  expect(await names()).toEqual(["alpha", "beta"]);
  expect(screen.queryByRole("button", { name: "Проект" })).toBeNull();
});

test("дерево проектов: открытый по ссылке отключённый проект в дереве не появляется, страница открыта", async () => {
  mockApi(API);
  renderAt("/p/3");
  expect(await names()).toEqual(["alpha", "beta"]);
  expect(await screen.findByRole("heading", { name: "стр:board" })).toBeTruthy();
});

test("дерево проектов: проекта нет в ответе — в дереве только известные проекты", async () => {
  mockApi({ ...API, "GET /api/projects": PROJECTS.slice(0, 2) });
  renderAt("/p/9");
  expect(await names()).toEqual(["alpha", "beta"]);
});

test("каркас: логотип — не заголовок, кнопки-иконки с подписью, плашки внизу меню, Toaster", async () => {
  mockApi({ "GET /api/health": HEALTH, "GET /api/projects": PROJECTS });
  renderAt("/p/1");
  // страница здесь подменена заглушкой без шапки: своего h1 каркас не даёт
  expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
  const logo = document.querySelector("[data-slot=logo]")!;
  expect([logo.tagName, logo.textContent]).toEqual(["DIV", "SHEBERHANA"]);
  expect(screen.getByRole("button", { name: /^Свернуть меню/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Поиск и команды" })).toBeTruthy();
  // одна строка состояния: подробности — в подсказке, а не в тексте меню
  expect(await screen.findByText("сервис работает · события: нет связи")).toBeTruthy();
  expect(screen.queryByText(/схема БД/)).toBeNull();
  expect(screen.getByRole("main")).toBeTruthy();
  expect(document.querySelector("[data-sonner-toaster], section[aria-label*='Notifications']")).toBeTruthy();
});

/** Счётчик у пункта «Ждёт меня» в меню (бейдж рядом с пунктом). */
function panelBadge(): string | null {
  const item = screen.getByRole("link", { name: "Ждёт меня" }).closest("li");
  return item?.querySelector("[data-slot=sidebar-menu-badge]")?.textContent ?? null;
}

test("счётчик «Ждёт меня» — сумма пунктов по проектам, а не totals.waiting", async () => {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": PROJECTS,
    "GET /api/dashboard": dashboard({
      projects: [dashboardProject({ id: 1, waiting: 5 }), dashboardProject({ id: 2, waiting: 7 })],
      totals: { ...dashboard().totals, waiting: 2 },
    }),
  });
  renderAt("/p/1");
  await waitFor(() => expect(panelBadge()).toBe("12"));
});

test("счётчика «Ждёт меня» нет, когда пунктов нет", async () => {
  let served = false;
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": PROJECTS,
    "GET /api/dashboard": () => {
      served = true;
      return json(
        dashboard({
          projects: [dashboardProject({ id: 1, waiting: 0 })],
          totals: { ...dashboard().totals, waiting: 0 },
        }),
      );
    },
  });
  renderAt("/p/1");
  await waitFor(() => expect(served).toBe(true));
  // дать ответу панели отрисоваться в меню
  await new Promise((r) => setTimeout(r, 20));
  expect(panelBadge()).toBeNull();
});

test("дерево проектов: пока список грузится — «проекты загружаются…»", async () => {
  mockApi({ "GET /api/health": HEALTH, "GET /api/projects": () => new Promise<Response>(() => {}) });
  renderAt("/p/1");
  const nav = screen.getByRole("navigation", { name: "Разделы" });
  expect(nav.textContent).toContain("проекты загружаются…");
});

test("дерево проектов: список не загрузился — строка с ошибкой, «Все проекты» — в ⌘K", async () => {
  mockApi({ "GET /api/health": HEALTH, "GET /api/projects": () => json({ error: "boom", message: "упало" }, 500) });
  const user = userEvent.setup();
  renderAt("/p/1");
  const nav = screen.getByRole("navigation", { name: "Разделы" });
  await waitFor(() => expect(nav.textContent).toContain("проекты не загрузились"));
  await user.keyboard("{Control>}k{/Control}");
  expect(await screen.findByRole("option", { name: "Все проекты" })).toBeTruthy();
});

test("каркас: старые классы шапки не используются", () => {
  mockApi({ "GET /api/health": HEALTH, "GET /api/projects": PROJECTS });
  const { container } = renderAt("/p/1");
  for (const cls of ["chip", "nav", "top", "stats", "theme-select", "project-select"]) {
    expect(container.querySelector(`[data-slot=sidebar-wrapper] .${cls}`)).toBeNull();
  }
});

test("боковое меню владельца: ссылка «Доска» на /board стоит после «Поиск и команды» и до дерева проектов", async () => {
  mockApi(API);
  renderAt("/p/1");
  await names();
  const header = document.querySelector<HTMLElement>("[data-sidebar=header]")!;
  const search = within(header).getByRole("button", { name: "Поиск и команды" });
  const board = within(header).getByRole("link", { name: "Доска" });
  const tree = document.querySelector<HTMLElement>("[data-slot=project-tree]")!;
  expect(board.getAttribute("href")).toBe("/board");
  expect(search.compareDocumentPosition(board) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(board.compareDocumentPosition(tree) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("боковое меню владельца: на /board «Доска» активна, на /p/1 — нет; нажатие открывает общую доску", async () => {
  mockApi(API);
  const user = userEvent.setup();
  const { router } = renderAt("/p/1");
  const header = document.querySelector<HTMLElement>("[data-sidebar=header]")!;
  const board = within(header).getByRole("link", { name: "Доска" });
  expect(board.getAttribute("data-active")).toBe("false");
  expect(board.getAttribute("aria-current")).toBeNull();

  await user.click(board);
  expect(router.state.location.pathname).toBe("/board");
  expect(await screen.findByRole("heading", { name: "стр:all-board" })).toBeTruthy();
  expect(board.getAttribute("data-active")).toBe("true");
  expect(board.getAttribute("aria-current")).toBe("page");
});

test("боковое меню человека со своим входом: ссылка «Доска» в меню одна", async () => {
  mockApi({
    "GET /api/health": () => json({ error: "forbidden", message: "только владельцу" }, 403),
    "GET /api/projects": [PROJECTS[0]],
    "GET /api/me": {
      actor: { kind: "user", user_id: 2, name: "Аня" },
      user: {
        id: 2,
        name: "Аня",
        telegram_user_id: 77,
        telegram_username: "anya",
        disabled: false,
        created: "2026-12-01 10:00:00",
        is_owner: false,
      },
      projects: [{ id: 1, name: "alpha", role: "member" }],
    },
    "GET /api/me/waiting": { user: { id: 2, name: "Аня", owner: false }, items: [], reminders: [], unread: 0 },
  });
  renderAt("/p/1");
  await screen.findByRole("button", { name: "Проект" });
  const sidebar = document.querySelector<HTMLElement>("[data-slot=sidebar]")!;
  const links = within(sidebar).getAllByRole("link", { name: "Доска" });
  expect(links).toHaveLength(1);
  expect(links[0]!.getAttribute("href")).toBe("/p/1");
});

test("боковое меню владельца по-английски: ссылка «Board» на /board", async () => {
  await setLanguageForTests("en");
  mockApi(API);
  renderAt("/board");
  const header = document.querySelector<HTMLElement>("[data-sidebar=header]")!;
  const board = await within(header).findByRole("link", { name: "Board" });
  expect(board.getAttribute("href")).toBe("/board");
  expect(board.getAttribute("aria-current")).toBe("page");
});
