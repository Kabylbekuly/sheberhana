import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App.tsx";
import { connectEvents } from "./events.ts";
import { FakeSocket, json, mockApi, newClient, renderAt } from "./test/helpers.tsx";
import { dashboard, dashboardAgent, dashboardProject, project } from "./test/fixtures.ts";
import { qk } from "./api.ts";
import { navGroups } from "./layout/nav.ts";

// Заглушки страниц рисуют свой заголовок как <h1> — как настоящая шапка (`PageHeader`).
vi.mock("./pages/dashboard/DashboardPage.tsx", () => ({ DashboardPage: () => <h1>стр:dashboard</h1> }));
vi.mock("./pages/all-board/AllProjectsBoardPage.tsx", () => ({ AllProjectsBoardPage: () => <h1>стр:all-board</h1> }));
vi.mock("./pages/projects/ProjectsPage.tsx", () => ({ ProjectsPage: () => <h1>стр:projects</h1> }));
vi.mock("./pages/projects/ProjectFormPage.tsx", () => ({ ProjectFormPage: () => <h1>стр:project-form</h1> }));
vi.mock("./pages/conversation/ConversationPage.tsx", () => ({ ConversationPage: () => <h1>стр:conversation</h1> }));
vi.mock("./pages/board/BoardPage.tsx", () => ({ BoardPage: () => <h1>стр:board</h1> }));
vi.mock("./pages/task-form/TaskFormPage.tsx", () => ({ TaskFormPage: () => <h1>стр:task-form</h1> }));
vi.mock("./pages/quick-task/QuickTaskPage.tsx", () => ({ QuickTaskPage: () => <h1>стр:quick-task</h1> }));
vi.mock("./pages/task/TaskPage.tsx", () => ({ TaskPage: () => <h1>стр:task</h1> }));
vi.mock("./pages/agents/AgentsPage.tsx", () => ({ AgentsPage: () => <h1>стр:agents</h1> }));
vi.mock("./pages/roles/RolesPage.tsx", () => ({ RolesPage: () => <h1>стр:roles</h1> }));
vi.mock("./pages/models/ModelsPage.tsx", () => ({ ModelsPage: () => <h1>стр:models</h1> }));
vi.mock("./pages/routing/RoutingPage.tsx", () => ({ RoutingPage: () => <h1>стр:routing</h1> }));
vi.mock("./pages/limits/LimitsPage.tsx", () => ({ LimitsPage: () => <h1>стр:limits</h1> }));
vi.mock("./pages/agent-builder/AgentListPage.tsx", () => ({ AgentListPage: () => <h1>стр:agent-list</h1> }));
vi.mock("./pages/agent-builder/AgentFormPage.tsx", () => ({ AgentFormPage: () => <h1>стр:agent-form</h1> }));
vi.mock("./pages/agent/AgentPage.tsx", () => ({ AgentPage: () => <h1>стр:agent</h1> }));
vi.mock("./pages/ratings/RatingsPage.tsx", () => ({ RatingsPage: () => <h1>стр:ratings</h1> }));
vi.mock("./pages/engines/EnginesPage.tsx",() => ({ EnginesPage: () => <h1>стр:engines</h1> }));
vi.mock("./pages/usage/UsagePage.tsx", () => ({ UsagePage: () => <h1>стр:usage</h1> }));
vi.mock("./pages/today/TodayPage.tsx", () => ({ TodayPage: () => <h1>стр:today</h1> }));
vi.mock("./pages/plans/detail/PlanPage.tsx", () => ({ PlanPage: () => <h1>стр:plan</h1> }));
vi.mock("./pages/orchestra/detail/OrchestraPage.tsx", () => ({ OrchestraPage: () => <h1>стр:orchestra</h1> }));
vi.mock("./pages/ideas/IdeasPage.tsx", async (orig) => ({
  ...(await orig<typeof import("./pages/ideas/IdeasPage.tsx")>()),
  IdeasPage: () => <h1>стр:ideas</h1>,
}));
vi.mock("./pages/chats/ChatPage.tsx", () => ({ ChatPage: () => <h1>стр:chat</h1> }));
vi.mock("./pages/orchestra/summary/OrchestraSummaryPage.tsx", () => ({
  OrchestraSummaryPage: () => <h1>стр:orchestra-summary</h1>,
}));
vi.mock("./pages/docs/list/DocsPage.tsx", () => ({ DocsPage: () => <h1>стр:docs</h1> }));
vi.mock("./pages/docs/DocPage.tsx", () => ({ DocPage: () => <h1>стр:doc</h1> }));
vi.mock("./pages/kb/view/KbPage.tsx",() => ({ KbPage: () => <h1>стр:kb</h1> }));
vi.mock("./pages/kb/view/KbTrashPage.tsx", () => ({ KbTrashPage: () => <h1>стр:kb-trash</h1> }));
vi.mock("./pages/kb/edit/KbEditPage.tsx", () => ({ KbEditPage: () => <h1>стр:kb-edit</h1> }));
vi.mock("./pages/kb/history/KbHistoryPage.tsx", () => ({ KbHistoryPage: () => <h1>стр:kb-history</h1> }));
vi.mock("./pages/kb/questions/KbQuestionsPage.tsx", () => ({ KbQuestionsPage: () => <h1>стр:kb-questions</h1> }));
vi.mock("./pages/kb-graph/KbGraphPage.tsx", () => ({ KbGraphPage: () => <h1>стр:kb-graph</h1> }));
vi.mock("./pages/project-overview/ProjectOverviewPage.tsx", () => ({ ProjectOverviewPage: () => <h1>стр:overview</h1> }));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const PROJECTS = [project({ id: 1, name: "alpha" }), project({ id: 2, name: "beta", path: "/work/beta" })];

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": PROJECTS,
    // дерево проектов в меню грузит чаты раскрытых проектов
    "GET /api/projects/1/chats": [],
    "GET /api/projects/2/chats": [],
    ...over,
  });
}

test("прямой адрес задачи показывает страницу без боковой панели", async () => {
  api();
  renderAt("/p/1/tasks/SPR-1-WEB-A");
  expect(await screen.findByRole("heading", { name: "стр:task" })).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("стр:board")).toBeNull();
});

test("состояние истории из прошлого открытия приложения не восстанавливает панель после F5", async () => {
  api();
  const { router } = renderAt("/p/1/tasks/SPR-1-WEB-A");
  await act(() => router.navigate("/p/1/tasks/SPR-1-WEB-A", {
    replace: true,
    state: { background: { pathname: "/p/1", search: "", hash: "", key: "old" }, panelSession: "previous-app-session", origin: "/p/1/tasks/SPR-1-WEB-A" },
  }));
  expect(await screen.findByRole("heading", { name: "стр:task" })).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("стр:board")).toBeNull();
});

test("/ — панель, адрес не меняется, «Ждёт меня» активна", async () => {
  api();
  const { router, client } = renderAt("/");
  expect(await screen.findByRole("heading", { name: "стр:dashboard" })).toBeTruthy();
  expect(current(footerNav())).toEqual(["Ждёт меня"]);
  // переброски нет: и после загрузки проектов адрес прежний
  await waitFor(() => expect(client.getQueryData(qk.projects())).toEqual(PROJECTS));
  // проект не выбран — в дереве проекты свёрнуты, переключателя «Проект» нет
  const nav = screen.getByRole("navigation", { name: "Разделы" });
  expect(linksOf(nav)).toEqual(TREE_CLOSED);
  expect(screen.queryByRole("button", { name: "Проект" })).toBeNull();
  expect(router.state.location.pathname).toBe("/");
});

test("/ — без проектов тоже панель, без переброски", async () => {
  api({ "GET /api/projects": [] });
  const { router } = renderAt("/");
  expect(await screen.findByRole("heading", { name: "стр:dashboard" })).toBeTruthy();
  expect(router.state.location.pathname).toBe("/");
});

/** Подпись, как её читает скринридер: без скрытых от него значков (буква проекта, точка состояния). */
function labelOf(el: Element): string {
  const copy = el.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll("[aria-hidden=true]")) hidden.remove();
  return copy.textContent ?? "";
}

/** Ссылки меню: [подпись, адрес]. */
const linksOf = (nav: HTMLElement) => [...nav.querySelectorAll("a")].map((a) => [labelOf(a), a.getAttribute("href")]);

const NEW_PROJECT: [string, string] = ["Подключить новый проект", "/projects/new"];

/** Дерево без раскрытых проектов: проекты по имени и «Подключить новый проект». */
const TREE_CLOSED = [["alpha", "/p/1"], ["beta", "/p/2"], NEW_PROJECT];

/** Дерево с раскрытым проектом `pid` без чатов: под ним «О проекте», «Доска», «Документы» и «Настройки» («Новый чат» — кнопка). */
const treeOpen = (pid: 1 | 2) => {
  const sub = [
    ["О проекте", `/p/${pid}/overview`],
    ["Доска", `/p/${pid}`],
    ["Документы", `/p/${pid}/docs`],
    ["Настройки", `/projects/${pid}/edit`],
  ];
  return pid === 1
    ? [["alpha", "/p/1"], ...sub, ["beta", "/p/2"], NEW_PROJECT]
    : [["alpha", "/p/1"], ["beta", "/p/2"], ...sub, NEW_PROJECT];
};

/** Низ меню владельца: «Ждёт меня», «Расход», «Настройки» — по порядку. */
const BOTTOM_LINKS = [
  ["Ждёт меня", "/"],
  ["Расход", "/usage"],
  ["Настройки", "/settings"],
];

/** Прежние пункты главной части меню: из меню владельца ушли, остались в ⌘K. */
const OLD_SECTIONS = ["Сегодня", "Идеи", "Чат", "База знаний", "Граф", "Проект"];

/** Пункты, ушедшие совсем (SPR-65): ни в меню, ни в ⌘K. */
const GONE_SECTIONS = ["Сегодня", "Идеи", "Чат", "Граф", "Проект", "Граф проекта", "Новый план", "История"];

/** Прежние разделы проекта `pid`, оставшиеся в ⌘K, и их адреса. */
const paletteSections = (pid: number) => [["База знаний", `/p/${pid}/kb`]];

const footerNav = () => screen.getByRole("navigation", { name: "Расход и настройки" });

/** Пункты палитры команд. */
async function paletteOptions(user: ReturnType<typeof userEvent.setup>): Promise<string[]> {
  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("dialog", { name: "Поиск и команды" });
  return screen.getAllByRole("option").map((o) => o.textContent ?? "");
}

test("/ — последний открытый проект раскрыт в дереве: его «Доска» и «Документы»; «Ждёт меня» активна внизу", async () => {
  localStorage.setItem("sheberhana.project", "2");
  api();
  const { router } = renderAt("/");
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  await waitFor(() => expect(linksOf(nav)).toEqual(treeOpen(2)));
  expect(screen.queryByRole("navigation", { name: "Вкладки проекта" })).toBeNull();
  expect(current(nav)).toEqual([]);
  expect(current(footerNav())).toEqual(["Ждёт меня"]);
  expect(router.state.location.pathname).toBe("/");
  expect(localStorage.getItem("sheberhana.project")).toBe("2");
});

test("/ — сохранённого проекта больше нет — в дереве ни один проект не раскрыт", async () => {
  localStorage.setItem("sheberhana.project", "9");
  api();
  const { client } = renderAt("/");
  await waitFor(() => expect(client.getQueryData(qk.projects())).toEqual(PROJECTS));
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  await waitFor(() => expect(linksOf(nav)).toEqual(TREE_CLOSED));
  expect(linksOf(footerNav())).toEqual(BOTTOM_LINKS);
});

test("меню владельца: дерево проектов с чатами, внизу три пункта со счётчиком «Ждёт меня», прежних разделов нет", async () => {
  const chat = {
    id: 5,
    project_id: 2,
    title: "Про релиз",
    agent_id: null,
    archived: false,
    created: "2026-12-03 10:00:00",
    updated: "2026-12-03 10:00:00",
    agent_name: null,
    engine: null,
    model: null,
    spent_usd: 0,
  };
  api({ "GET /api/projects/2/chats": [chat], "GET /api/dashboard": DASH });
  renderAt("/p/2");
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  // проект раскрыт: «О проекте», «Новый чат», его чаты, «Доска», «Документы», «Настройки»
  await waitFor(() =>
    expect(linksOf(nav)).toEqual([
      ["alpha", "/p/1"],
      ["beta", "/p/2"],
      ["О проекте", "/p/2/overview"],
      ["Про релиз", "/p/2/c/5"],
      ["Доска", "/p/2"],
      ["Документы", "/p/2/docs"],
      ["Настройки", "/projects/2/edit"],
      NEW_PROJECT,
    ]),
  );
  expect(within(nav).getByRole("button", { name: "Новый чат" })).toBeTruthy();
  expect(current(nav)).toEqual(["Доска"]);
  // внизу — «Ждёт меня» со счётчиком внимания, «Расход», «Настройки»
  expect(linksOf(footerNav())).toEqual(BOTTOM_LINKS);
  await waitFor(() => expect(badgeOf(footerNav(), "Ждёт меня")?.textContent).toBe("2"));
  expect(badgeOf(footerNav(), "Ждёт меня")?.getAttribute("data-tone")).toBe("attention");
  // прежних разделов в меню нет
  const sidebar = document.querySelector<HTMLElement>("[data-slot=sidebar]")!;
  for (const label of OLD_SECTIONS) expect(within(sidebar).queryByRole("link", { name: label })).toBeNull();
});

test("⌘K находит прежние разделы меню, и они открываются по своим адресам", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/kb/3/history");
  for (const [label, path] of paletteSections(1)) {
    expect(await paletteOptions(user)).toContain(label);
    await user.click(screen.getByRole("option", { name: label! }));
    expect(router.state.location.pathname).toBe(path);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }
});

test.each([
  ["/projects", "стр:projects"],
  ["/projects/new", "стр:project-form"],
  ["/projects/1/edit", "стр:project-form"],
  ["/p/1", "стр:board"],
  ["/p/1/tasks/new", "стр:task-form"],
  ["/p/1/tasks/quick", "стр:quick-task"],
  ["/p/1/tasks/SPR-1-WEB-ADD_X/edit", "стр:task-form"],
  ["/p/1/tasks/SPR-1-WEB-ADD_X", "стр:task"],
  ["/p/1/agents", "стр:agents"],
  // ушедшие из меню адреса перенаправляют (SPR-65): «Сегодня» и «Идеи» — в «Ждёт меня», проектные — на доску
  ["/today", "стр:dashboard"],
  ["/today/2026-11-24", "стр:dashboard"],
  ["/p/1/day", "стр:board"],
  ["/p/1/day/2026-11-24", "стр:board"],
  ["/ideas", "стр:dashboard"],
  ["/ideas/5", "стр:dashboard"],
  ["/ideas?project=1", "стр:board"],
  // отдельные оркестры и планы — как раньше, их списки — на доску
  ["/p/1/plans", "стр:board"],
  ["/p/1/plans/5", "стр:plan"],
  ["/p/1/orchestras", "стр:board"],
  ["/p/1/orchestras/3", "стр:orchestra"],
  ["/p/1/orchestras/3/summary", "стр:orchestra-summary"],
  ["/p/1/chats", "стр:board"],
  // старая идея без перенесённого чата — чаты проекта
  ["/p/1/chats/3", "стр:board"],
  ["/p/1/chat", "стр:board"],
  ["/p/1/chat/report", "стр:board"],
  ["/p/1/room/3", "стр:board"],
  ["/p/1/docs", "стр:docs"],
  ["/p/1/docs/3", "стр:doc"],
  ["/p/1/kb", "стр:kb"],
  ["/p/1/kb/3", "стр:kb"],
  ["/p/1/kb/3/edit", "стр:kb-edit"],
  ["/p/1/kb/3/history", "стр:kb-history"],
  ["/p/1/kb/new", "стр:kb-edit"],
  ["/p/1/kb/trash", "стр:kb-trash"],
  ["/p/1/kb/questions", "стр:kb-questions"],
  ["/p/1/kb/graph", "стр:docs"],
  ["/p/1/overview", "стр:overview"],
  ["/p/1/history", "стр:overview"],
  ["/usage", "стр:usage"],
  ["/roles", "стр:roles"],
  ["/models", "стр:models"],
  ["/routing", "стр:routing"],
  ["/limits", "стр:limits"],
  ["/notifications", "Уведомления"],
  ["/notifications/all", "Все уведомления"],
  ["/ratings", "стр:ratings"],
  ["/agents", "стр:agent-list"],
  ["/agents/new", "стр:agent-form"],
  ["/agents/3/edit", "стр:agent-form"],
  ["/agents/3", "стр:agent"],
  ["/engines", "стр:engines"],
  // «Общая доска» — «Доска» в режиме «все проекты»
  ["/board", "стр:all-board"],
  // «Настройки» — первая вкладка или названная
  ["/settings", "стр:roles"],
  ["/settings/models", "стр:models"],
  ["/settings/nope", "стр:roles"],
  ["/nope/at/all", "Нет такой страницы"],
])("%s — своя страница", async (url, title) => {
  api();
  renderAt(url);
  expect(await screen.findByRole("heading", { level: 1, name: title })).toBeTruthy();
  // единственный <h1> — заголовок страницы; логотип «SHEBERHANA» — не заголовок
  expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual([title]);
  expect(screen.queryByRole("heading", { name: "SHEBERHANA" })).toBeNull();
  for (const logo of document.querySelectorAll('[data-slot="logo"]')) expect(logo.textContent).toBe("SHEBERHANA");
});

test("404: заголовок, «На главную» и «К проектам»", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/nope");
  expect(await screen.findByRole("heading", { level: 1, name: "Нет такой страницы" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "На главную" }).getAttribute("href")).toBe("/");
  await user.click(screen.getByRole("link", { name: "К проектам" }));
  expect(router.state.location.pathname).toBe("/projects");
});

test("навигация: с проектом — он раскрыт в дереве, внизу «Ждёт меня», «Расход», «Настройки»; активный выделен; проект запоминается", async () => {
  api();
  renderAt("/p/2/docs");
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  await waitFor(() => expect(linksOf(nav)).toEqual(treeOpen(2)));
  expect(linksOf(footerNav())).toEqual(BOTTOM_LINKS);
  expect(current(nav)).toEqual(["Документы"]);
  expect(nav.querySelector("a[aria-current=page]")?.getAttribute("data-active")).toBe("true");
  expect(localStorage.getItem("sheberhana.project")).toBe("2");
});

test("имя проекта видно в меню ровно в одном месте — в дереве; переключателя «Проект» и дубля «Проект: …» нет", async () => {
  api();
  renderAt("/p/2/kb");
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  expect(await within(nav).findAllByRole("link", { name: "beta" })).toHaveLength(1);
  const sidebar = document.querySelector<HTMLElement>("[data-slot=sidebar]")!;
  expect(screen.queryByRole("button", { name: "Проект" })).toBeNull();
  expect(sidebar.querySelectorAll("[data-slot=project-name]")).toHaveLength(0);
  expect(footerNav().textContent).not.toContain("beta");
  expect(sidebar.textContent).not.toContain("Проект: ");
});

function current(nav: HTMLElement): (string | null)[] {
  return [...nav.querySelectorAll("a[aria-current=page]")].map((a) => a.textContent);
}

/** Пункты дерева проекта: на их адресах активен пункт в меню; прежние разделы подсвечивает только их `active` (⌘K). */
const TREE_ITEMS = new Set(["Доска", "Документы"]);

test.each([
  // ушедшие адреса перенаправляют: подсвечен тот пункт, куда они привели
  ["/p/1", "Доска"],
  ["/p/1/tasks/new", "Доска"],
  ["/p/1/tasks/quick", "Доска"],
  ["/p/1/tasks/SPR-1-WEB-ADD_X", "Доска"],
  ["/p/1/tasks/SPR-1-WEB-ADD_X/edit", "Доска"],
  ["/p/1/kb", "База знаний"],
  ["/p/1/kb/3", "База знаний"],
  ["/p/1/kb/3/edit", "База знаний"],
  ["/p/1/kb/trash", "База знаний"],
  ["/p/1/kb/questions", "База знаний"],
  ["/p/1/kb/graph", "Документы"],
  ["/p/1/chat", "Доска"],
  ["/p/1/room/3", "Доска"],
  ["/p/1/docs", "Документы"],
  ["/p/1/docs/3", "Документы"],
  ["/p/1/plans", "Доска"],
  ["/p/1/orchestras", "Доска"],
  ["/p/1/chats", "Доска"],
  ["/p/1/chats/3", "Доска"],
  ["/p/1/day", "Доска"],
  ["/p/1/day/2026-11-24", "Доска"],
  ["/board", "Доска"],
])("разделы проекта: на адресе %s раздел «%s» — единственный активный", async (url, tab) => {
  api();
  const { router } = renderAt(url);
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  // раздел по адресу (после переадресаций) — тот же расчёт, что у пунктов ⌘K и меню человека со входом
  await waitFor(() => {
    const { pathname } = router.state.location;
    const pid = /^\/p\/(\d+)/.exec(pathname)?.[1];
    const main = navGroups(pid ? Number(pid) : null)[0]!.items;
    expect(main.filter((i) => i.active(pathname)).map((i) => i.label)).toEqual([tab]);
  });
  // в меню владельца подсвечен пункт дерева, если раздел в дереве есть; иначе — ничего
  // (страницы базы знаний в дереве — под «Документами»)
  const inTree = (TREE_ITEMS.has(tab) || tab === "База знаний") && url.startsWith("/p/1");
  const treeLabel = tab === "База знаний" ? "Документы" : tab;
  await waitFor(() => expect(current(nav)).toEqual(inTree ? [treeLabel] : []));
});

test("ни на одной странице проекта нет полосы вкладок", async () => {
  api();
  for (const url of ["/p/1", "/p/1/overview", "/p/1/kb", "/p/1/plans", "/p/1/orchestras", "/p/1/history", "/p/1/day", "/p/1/agents"]) {
    const { unmount } = renderAt(url);
    await screen.findByRole("navigation", { name: "Разделы" });
    expect(screen.queryByRole("navigation", { name: "Вкладки проекта" })).toBeNull();
    expect(document.querySelector("[data-slot=project-tabs]")).toBeNull();
    unmount();
  }
});

test("разделы проекта: из любой страницы проекта одним нажатием в дереве — на «О проекте», «Доску» и «Документы»", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/kb/3/history");
  for (const [label, path] of [
    ["О проекте", "/p/1/overview"],
    ["Доска", "/p/1"],
    ["Документы", "/p/1/docs"],
    ["Настройки", "/projects/1/edit"],
  ]) {
    const nav = await screen.findByRole("navigation", { name: "Разделы" });
    await user.click(await within(nav).findByRole("link", { name: label! }));
    expect(router.state.location.pathname).toBe(path);
    expect(current(nav)).toEqual([label]);
  }
});

test("счётчики проекта (живые исполнители у «Проекта», в работе и на проверке у «Доски») — в главной группе, меню владельца показывает состояние точкой", async () => {
  api({ "GET /api/dashboard": DASH });
  renderAt("/p/2/overview");
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  const beta = await within(nav).findByRole("link", { name: "beta" });
  await waitFor(() => expect(beta.querySelector("[data-slot=state-dot]")?.getAttribute("data-state")).toBe("waiting"));
  // в дереве счётчиков нет: они у пунктов главной группы (⌘K и меню человека со входом)
  expect(nav.querySelector("[data-sidebar=menu-badge]")).toBeNull();
  const main = navGroups(2, { waiting: 2, inFlight: 3, agents: 2 })[0]!.items;
  const badge = (label: string) => main.find((i) => i.label === label)?.badge;
  expect(badge("Проект")).toBeUndefined();
  expect(badge("Доска")?.count).toBe(3);
});

test("при переходе к другому проекту дерево раскрывает новый проект", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/history");
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  await waitFor(() => expect(linksOf(nav)).toEqual(treeOpen(1)));
  await user.click(within(nav).getByRole("link", { name: "beta" }));
  expect(router.state.location.pathname).toBe("/p/2");
  await waitFor(() => expect(linksOf(nav)).toEqual(treeOpen(2)));
  expect(current(nav)).toEqual(["Доска"]);
});

test("старая идея `/p/1/chats/3` открывает перенесённый чат (`source=idea:3`)", async () => {
  const chat = {
    id: 8,
    project_id: 1,
    title: "Идея",
    agent_id: null,
    archived: false,
    source: "idea:3",
    read_only: true,
    created: "2026-12-03 10:00:00",
    updated: "2026-12-03 10:00:00",
    agent_name: null,
    engine: null,
    model: null,
    spent_usd: 0,
  };
  const { calls } = api({ "GET /api/projects/1/chats?source=idea%3A3": [chat] });
  const { router } = renderAt("/p/1/chats/3");
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/c/8"));
  expect(calls.some((c) => c.url === "/api/projects/1/chats?source=idea%3A3")).toBe(true);
});

test("старая идея без перенесённого чата и сбой запроса ведут в чаты проекта", async () => {
  api({ "GET /api/projects/1/chats?source=idea%3A3": [] });
  const first = renderAt("/p/1/chats/3");
  await waitFor(() => expect(first.router.state.location.pathname).toBe("/p/1"));
  first.unmount();
  api({ "GET /api/projects/1/chats?source=idea%3A3": () => new Response("{}", { status: 500 }) });
  const second = renderAt("/p/1/chats/3");
  await waitFor(() => expect(second.router.state.location.pathname).toBe("/p/1"));
});

test("старые адреса перенаправляют: проектные — на доску, «Граф» — в «Документы», «Сегодня» и «Идеи» — в «Ждёт меня»", async () => {
  api();
  const where = async (url: string) => {
    const { router, unmount } = renderAt(url);
    await waitFor(() => expect(router.state.location.pathname).not.toBe(url.split("?")[0]));
    const at = router.state.location.pathname + router.state.location.search;
    unmount();
    return at;
  };
  expect(await where("/p/1/history")).toBe("/p/1/overview?tab=history");
  for (const url of ["/p/1/day", "/p/1/day/2026-11-24", "/p/1/chat", "/p/1/chat/report", "/p/1/room/3", "/p/1/chats", "/p/1/plans", "/p/1/orchestras"]) {
    expect(await where(url)).toBe("/p/1");
  }
  expect(await where("/p/1/kb/graph")).toBe("/p/1/docs");
  for (const url of ["/today", "/today/2026-11-24", "/ideas", "/ideas/5"]) expect(await where(url)).toBe("/");
  expect(await where("/ideas?project=2")).toBe("/p/2");
  // «Настройки» — общий адрес ведёт на первую вкладку, `/settings/<вкладка>` — на её прежний адрес
  expect(await where("/settings")).toBe("/roles");
  expect(await where("/settings/limits")).toBe("/limits");
  expect(await where("/settings/ratings")).toBe("/ratings");
});

/** Полоса вкладок «Настроек»: [подпись, адрес]. */
const settingsTabs = () => linksOf(screen.getByRole("navigation", { name: "Вкладки настроек" }));

test("«Настройки» — одна страница со вкладками; каждая вкладка — прежний адрес, текущая выделена", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/models");
  expect(await screen.findByRole("heading", { level: 1, name: "стр:models" })).toBeTruthy();
  expect(settingsTabs()).toEqual([
    ["Роли", "/roles"],
    ["Модели", "/models"],
    ["Выбор модели", "/routing"],
    ["Движки", "/engines"],
    ["Лимиты", "/limits"],
    ["Уведомления", "/notifications"],
    ["Резервная копия", "/backup"],
    ["Шаблоны агентов", "/agents"],
    ["Рейтинг", "/ratings"],
    ["Внешние ИИ", "/mcp-keys"],
    ["Журнал", "/audit"],
  ]);
  const tabs = screen.getByRole("navigation", { name: "Вкладки настроек" });
  expect(current(tabs)).toEqual(["Модели"]);
  expect(current(footerNav())).toEqual(["Настройки"]);
  await user.click(within(tabs).getByRole("link", { name: "Рейтинг" }));
  expect(router.state.location.pathname).toBe("/ratings");
  expect(await screen.findByRole("heading", { level: 1, name: "стр:ratings" })).toBeTruthy();
  expect(current(screen.getByRole("navigation", { name: "Вкладки настроек" }))).toEqual(["Рейтинг"]);
});

test("«Настройки»: страницы агента — вкладка «Шаблоны агентов»; лента уведомлений — вне настроек", async () => {
  api();
  const { unmount } = renderAt("/agents/3");
  await screen.findByRole("heading", { level: 1, name: "стр:agent" });
  expect(current(screen.getByRole("navigation", { name: "Вкладки настроек" }))).toEqual(["Шаблоны агентов"]);
  expect(current(footerNav())).toEqual(["Настройки"]);
  unmount();
  renderAt("/notifications/all");
  await screen.findByRole("heading", { level: 1, name: "Все уведомления" });
  expect(screen.queryByRole("navigation", { name: "Вкладки настроек" })).toBeNull();
  expect(current(footerNav())).toEqual([]);
});

test("навигация: без проекта — в дереве проекты свёрнуты, «Подключить новый проект»; общая доска — в ⌘K; «Расход» активен внизу", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/usage");
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  await waitFor(() => expect(linksOf(nav)).toEqual(TREE_CLOSED));
  expect(current(nav)).toEqual([]);
  expect(current(footerNav())).toEqual(["Расход"]);
  // «Доска» без проекта в палитре — доска всех проектов
  expect(await paletteOptions(user)).toContain("Доска");
  await user.click(screen.getByRole("option", { name: "Доска" }));
  expect(router.state.location.pathname).toBe("/board");
});

test("навигация: подписей групп и сворачиваемых групп нет; раскрываются только проекты дерева, уведомления и тема", async () => {
  api();
  renderAt("/p/2");
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  await waitFor(() => expect(linksOf(nav)).toEqual(treeOpen(2)));
  expect(document.querySelectorAll("[data-sidebar=group-label]")).toHaveLength(0);
  // раскрывающиеся кнопки в меню — проекты дерева, колокольчик уведомлений и тема; сворачиваемых групп нет
  expect(
    [...document.querySelectorAll("[data-slot=sidebar] button[aria-expanded]")]
      .map((b) => (b.getAttribute("aria-label") ?? "").replace(/^Уведомления.*/, "Уведомления"))
      .sort(),
  ).toEqual(["Развернуть проект alpha", "Свернуть проект beta", "Тема", "Уведомления"]);
  // тема — значок в шапке меню, а не пункт меню
  const theme = screen.getByRole("button", { name: "Тема" });
  expect(theme.closest("[data-sidebar=header]")).toBeTruthy();
  expect(theme.closest("[data-sidebar=menu-item]")).toBeNull();
});

test("все адреса из routes.tsx доступны из меню или палитры команд", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/p/1");
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  await within(nav).findByRole("link", { name: "Документы" });
  const hrefs = new Set(
    [...document.querySelectorAll("[data-slot=sidebar] a")].map((a) => a.getAttribute("href") ?? ""),
  );
  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("dialog", { name: "Поиск и команды" });
  const options = screen.getAllByRole("option").map((o) => o.textContent ?? "");
  // в меню: «Ждёт меня», «Расход», «Настройки», проекты с «Доской» и «Документами», «Подключить новый проект»
  // (остальные адреса — страницы внутри них: задача, страница базы, план, агент…)
  for (const to of ["/", "/usage", "/settings", "/p/1", "/p/1/overview", "/p/1/docs", "/projects/1/edit", "/p/2", "/projects/new"]) {
    expect(hrefs.has(to)).toBe(true);
  }
  // прежние разделы, старые адреса, вкладки «Настроек», общая доска и исполнители — не пункты меню
  for (const to of [
    "/ideas",
    "/today",
    "/p/1/chat",
    "/p/1/kb",
    "/p/1/kb/graph",
    "/p/1/plans",
    "/p/1/orchestras",
    "/p/1/chats",
    "/p/1/history",
    "/p/1/day",
    "/board",
    "/roles",
    "/agents",
    "/p/1/agents",
  ]) {
    expect(hrefs.has(to)).toBe(false);
  }
  // их находит палитра команд
  for (const label of [
    "База знаний",
    "Доска",
    "Документы",
    "Все проекты",
    "Общая доска",
    "Исполнители",
    "Настройки",
    "Роли",
    "Модели",
    "Выбор модели",
    "Движки",
    "Лимиты",
    "Уведомления",
    "Резервная копия",
    "Шаблоны агентов",
    "Рейтинг",
    "Подключить проект",
    "Новая задача",
    "Новая страница базы знаний",
  ]) {
    expect(options).toContain(label);
  }
  // пять разделов, ушедших в SPR-65, и их действия в палитре не показываются
  for (const label of GONE_SECTIONS) expect(options).not.toContain(label);
});

const DASH = dashboard({
  projects: [
    dashboardProject({
      id: 2,
      name: "beta",
      state: "waiting",
      waiting: 2,
      counts: { draft: 0, new: 1, work: 2, review: 1, hold: 0, done: 5, old: 0 },
      agents: [dashboardAgent({ project_id: 2 }), dashboardAgent({ project_id: 2, name: "dev-2", agent_id: 4 })],
    }),
  ],
  totals: { projects: 1, working: 0, waiting: 3, idle: 0, error: 0, agents: 2, usage_today: { cost_usd: 0, tokens: 0 } },
});

const badgeOf = (nav: HTMLElement, label: string) =>
  [...nav.querySelectorAll("[data-sidebar=menu-item]")]
    .find((li) => li.querySelector("a")?.textContent === label)
    ?.querySelector("[data-sidebar=menu-badge]");

test("счётчики: «Ждёт меня» внизу (внимание); у «Расхода» и «Настроек» и в дереве счётчиков нет", async () => {
  api({ "GET /api/dashboard": DASH });
  renderAt("/p/2/kb");
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  await waitFor(() => expect(badgeOf(footerNav(), "Ждёт меня")?.textContent).toBe("2"));
  expect(badgeOf(footerNav(), "Ждёт меня")?.getAttribute("data-tone")).toBe("attention");
  expect(badgeOf(footerNav(), "Расход")).toBeNull();
  expect(badgeOf(footerNav(), "Настройки")).toBeNull();
  expect(nav.querySelector("[data-sidebar=menu-badge]")).toBeNull();
});

test("главная группа меню и палитры: «Сегодня», «Идеи», «Чат», «Граф», «Проект» нет ни с проектом, ни без", () => {
  const stats = { waiting: 0, ideas: 4, inFlight: 0, agents: 2 };
  for (const pid of [null, 1]) {
    const labels = navGroups(pid, stats)[0]!.items.map((i) => i.label);
    for (const gone of ["Сегодня", "Идеи", "Чат", "Граф", "Проект"]) expect(labels).not.toContain(gone);
  }
  expect(navGroups(1, stats)[0]!.items.map((i) => i.label)).toEqual(["Ждёт меня", "Доска", "Документы", "База знаний"]);
});

test("счётчики: ноль не показывается", async () => {
  api({ "GET /api/dashboard": dashboard({ projects: [], totals: { ...DASH.totals, waiting: 0, agents: 0 } }) });
  const { client } = renderAt("/p/2");
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  await waitFor(() => expect(client.getQueryData(qk.dashboard())).toBeTruthy());
  expect(nav.querySelector("[data-sidebar=menu-badge]")).toBeNull();
  expect(footerNav().querySelector("[data-sidebar=menu-badge]")).toBeNull();
});

test("дерево проектов: у каждого проекта — точка его состояния", async () => {
  api({
    "GET /api/dashboard": dashboard({
      projects: [
        dashboardProject({ id: 1, name: "alpha", state: "working", agents: [dashboardAgent({ project_id: 1 })] }),
        DASH.projects[0]!,
      ],
      totals: DASH.totals,
    }),
  });
  renderAt("/p/2");
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  const dot = (name: string) =>
    within(nav).queryByRole("link", { name })?.querySelector("[data-slot=state-dot]")?.getAttribute("data-state");
  await waitFor(() => expect(dot("beta")).toBe("waiting"));
  expect(dot("alpha")).toBe("working");
});

test("дерево проектов: проект ведёт на свою доску, «Подключить новый проект» — на /projects/new, «Все проекты» — в ⌘K", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1");
  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  await user.click(await within(nav).findByRole("link", { name: "beta" }));
  expect(router.state.location.pathname).toBe("/p/2");
  await user.click(within(nav).getByRole("link", { name: "Подключить новый проект" }));
  expect(router.state.location.pathname).toBe("/projects/new");
  expect(await paletteOptions(user)).toContain("Все проекты");
  await user.click(screen.getByRole("option", { name: "Все проекты" }));
  expect(router.state.location.pathname).toBe("/projects");
});

test("на телефоне меню выезжает и закрывается после перехода", async () => {
  vi.stubGlobal("innerWidth", 375);
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1");
  await user.click(await screen.findByRole("button", { name: "Меню" }));
  const sheet = await screen.findByRole("dialog");
  await user.click(await within(sheet).findByRole("link", { name: "Документы" }));
  expect(router.state.location.pathname).toBe("/p/1/docs");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

async function pickTheme(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole("button", { name: "Тема" }));
  await user.click(await screen.findByRole("menuitemradio", { name }));
}

test("тема по умолчанию — тёмная; выбор пишется в data-theme и localStorage", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/usage");
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(localStorage.getItem("sheberhana.theme")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Тема" }));
  expect((await screen.findByRole("menuitemradio", { name: "тёмная" })).getAttribute("aria-checked")).toBe("true");
  await user.keyboard("{Escape}");
  await pickTheme(user, "светлая");
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(localStorage.getItem("sheberhana.theme")).toBe("light");
  await pickTheme(user, "тёмная");
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(localStorage.getItem("sheberhana.theme")).toBe("dark");
});

test("тема «как в системе» ставит light/dark по prefers-color-scheme и следит за сменой", async () => {
  let dark = false;
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return query.includes("prefers-color-scheme: dark") ? dark : false;
    },
    media: query,
    onchange: null,
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
  api();
  const user = userEvent.setup();
  renderAt("/usage");
  await pickTheme(user, "как в системе");
  expect(localStorage.getItem("sheberhana.theme")).toBe("system");
  expect(document.documentElement.dataset.theme).toBe("light");
  dark = true;
  act(() => listeners.forEach((l) => l()));
  expect(document.documentElement.dataset.theme).toBe("dark");
  await pickTheme(user, "светлая");
  expect(document.documentElement.dataset.theme).toBe("light");
});

test("сохранённая тема видна в переключателе", async () => {
  localStorage.setItem("sheberhana.theme", "light");
  api();
  renderAt("/usage");
  expect(screen.getByRole("button", { name: "Тема" }).textContent).toBe("Тема: светлая");
  expect(document.documentElement.dataset.theme).toBe("light");
});

test("ответ 200 — одна строка «сервис работает · события: нет связи» (события не подключены); версия — в подсказке", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/usage");
  const line = await screen.findByText("сервис работает · события: нет связи");
  expect(line.closest("[data-tone]")?.getAttribute("data-tone")).toBe("warn");
  expect(screen.queryByText(/схема БД/)).toBeNull();
  await user.hover(line);
  expect((await screen.findAllByText("v0.1.0 · схема БД 7 · события: нет связи")).length).toBeGreaterThan(0);
});

test("ответ 401 — сервис недоступен", async () => {
  api({ "GET /api/health": () => json({ error: "unauthorized", message: "нужен токен" }, 401) });
  renderAt("/usage");
  expect(await screen.findByText(/сервис недоступен: нужен токен/)).toBeTruthy();
});

test("плашка связи событий", async () => {
  api();
  FakeSocket.reset();
  const client = newClient();
  renderAt("/usage", { client });
  expect(await screen.findByText("сервис работает · события: нет связи")).toBeTruthy();
  const close = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  FakeSocket.last().open();
  const ok = await screen.findByText("сервис работает");
  expect(ok.closest("[data-tone]")?.getAttribute("data-tone")).toBe("ok");
  FakeSocket.last().drop();
  expect(await screen.findByText("сервис работает · события: нет связи")).toBeTruthy();
  close();
});

test("событие сокета «notification»: колокольчик в шапке +1 без перезагрузки", async () => {
  api({ "GET /api/notifications/unread-count": { count: 2 } });
  FakeSocket.reset();
  const client = newClient();
  // страницы здесь — заглушки; настоящая шапка — у «Нет такой страницы»
  renderAt("/nope", { client });
  const bell = () => document.querySelector<HTMLButtonElement>("[data-slot=notifications-bell]");
  await waitFor(() => expect(bell()?.getAttribute("aria-label")).toBe("Уведомления: 2 непрочитанных"));
  const close = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  FakeSocket.last().open();
  const notification = {
    id: 9,
    kind: "hold_question",
    project_id: 1,
    task_id: "SPR-1-WEB-A",
    title: "Вопрос по SPR-1-WEB-A",
    text: "какой цвет кнопки?",
    url: "/p/1/tasks/SPR-1-WEB-A",
    time: "2026-11-28 10:00:00",
    read: false,
  };
  act(() => FakeSocket.last().emit({ type: "notification", project_id: 1, notification }));
  await waitFor(() => expect(bell()?.getAttribute("aria-label")).toBe("Уведомления: 3 непрочитанных"));
  expect(bell()!.querySelector("[data-slot=unread-dot]")).toBeTruthy();
  close();
});

test("App — браузерный роутер, / показывает панель и остаётся на /", async () => {
  api();
  const client = newClient();
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "стр:dashboard" })).toBeTruthy();
  await waitFor(() => expect(client.getQueryData(qk.projects())).toEqual(PROJECTS));
  expect(location.pathname).toBe("/");
});
