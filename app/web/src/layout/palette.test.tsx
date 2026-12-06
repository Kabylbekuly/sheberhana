import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockApi, renderAt } from "../test/helpers.tsx";
import { project, task } from "../test/fixtures.ts";

vi.mock("../pages/all-board/AllProjectsBoardPage.tsx", () => ({ AllProjectsBoardPage: () => <h2>стр:all-board</h2> }));
vi.mock("../pages/projects/ProjectsPage.tsx", () => ({ ProjectsPage: () => <h2>стр:projects</h2> }));
vi.mock("../pages/projects/ProjectFormPage.tsx", () => ({ ProjectFormPage: () => <h2>стр:project-form</h2> }));
vi.mock("../pages/board/BoardPage.tsx", () => ({ BoardPage: () => <h2>стр:board</h2> }));
vi.mock("../pages/task-form/TaskFormPage.tsx", () => ({ TaskFormPage: () => <h2>стр:task-form</h2> }));
vi.mock("../pages/quick-task/QuickTaskPage.tsx", () => ({ QuickTaskPage: () => <h2>стр:quick-task</h2> }));
vi.mock("../pages/task/TaskPage.tsx", () => ({ TaskPage: () => <h2>стр:task</h2> }));
vi.mock("../pages/agents/AgentsPage.tsx", () => ({ AgentsPage: () => <h2>стр:agents</h2> }));
vi.mock("../pages/roles/RolesPage.tsx", () => ({ RolesPage: () => <h2>стр:roles</h2> }));
vi.mock("../pages/models/ModelsPage.tsx", () => ({ ModelsPage: () => <h2>стр:models</h2> }));
vi.mock("../pages/agent-builder/AgentListPage.tsx", () => ({ AgentListPage: () => <h2>стр:agent-list</h2> }));
vi.mock("../pages/agent-builder/AgentFormPage.tsx", () => ({ AgentFormPage: () => <h2>стр:agent-form</h2> }));
vi.mock("../pages/agent/AgentPage.tsx", () => ({ AgentPage: () => <h2>стр:agent</h2> }));
vi.mock("../pages/ratings/RatingsPage.tsx", () => ({ RatingsPage: () => <h2>стр:ratings</h2> }));
vi.mock("../pages/engines/EnginesPage.tsx",() => ({ EnginesPage: () => <h2>стр:engines</h2> }));
vi.mock("../pages/usage/UsagePage.tsx", () => ({ UsagePage: () => <h2>стр:usage</h2> }));
vi.mock("../pages/today/TodayPage.tsx", () => ({ TodayPage: () => <h2>стр:today</h2> }));
vi.mock("../pages/plans/detail/PlanPage.tsx", () => ({ PlanPage: () => <h2>стр:plan</h2> }));
vi.mock("../pages/orchestra/detail/OrchestraPage.tsx", () => ({ OrchestraPage: () => <h2>стр:orchestra</h2> }));
vi.mock("../pages/ideas/IdeasPage.tsx", async (orig) => ({
  ...(await orig<typeof import("../pages/ideas/IdeasPage.tsx")>()),
  IdeasPage: () => <h2>стр:ideas</h2>,
}));
vi.mock("../pages/chats/ChatPage.tsx", () => ({ ChatPage: () => <h2>стр:chat</h2> }));
vi.mock("../pages/orchestra/summary/OrchestraSummaryPage.tsx", () => ({
  OrchestraSummaryPage: () => <h2>стр:orchestra-summary</h2>,
}));
vi.mock("../pages/docs/list/DocsPage.tsx", () => ({ DocsPage: () => <h2>стр:docs</h2> }));
vi.mock("../pages/docs/DocPage.tsx", () => ({ DocPage: () => <h2>стр:doc</h2> }));
vi.mock("../pages/kb/view/KbPage.tsx",() => ({ KbPage: () => <h2>стр:kb</h2> }));
vi.mock("../pages/kb/view/KbTrashPage.tsx", () => ({ KbTrashPage: () => <h2>стр:kb-trash</h2> }));
vi.mock("../pages/kb/edit/KbEditPage.tsx", () => ({ KbEditPage: () => <h2>стр:kb-edit</h2> }));
vi.mock("../pages/kb/history/KbHistoryPage.tsx", () => ({ KbHistoryPage: () => <h2>стр:kb-history</h2> }));
vi.mock("../pages/kb/questions/KbQuestionsPage.tsx", () => ({ KbQuestionsPage: () => <h2>стр:kb-questions</h2> }));
vi.mock("../pages/kb-graph/KbGraphPage.tsx", () => ({ KbGraphPage: () => <h2>стр:kb-graph</h2> }));
vi.mock("../pages/project-overview/ProjectOverviewPage.tsx", () => ({ ProjectOverviewPage: () => <h2>стр:overview</h2> }));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const PROJECTS = [
  project({ id: 1, name: "alpha" }),
  project({ id: 2, name: "beta", path: "/work/beta" }),
  project({ id: 3, name: "gamma", path: "/work/gamma", archived: true }),
];
const TASKS = [
  task({ id: "SPR-1-WEB-ADD_BUTTON", title: "Кнопка сохранения" }),
  task({ id: "SPR-1-API-FIX_LIMIT", title: "Лимит запросов" }),
];

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function api() {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": PROJECTS,
    "GET /api/projects/1/tasks": TASKS,
    // дерево проектов в меню раскрывает текущий проект и грузит его чаты
    "GET /api/projects/1/chats": [],
  });
}

function options(): string[] {
  return screen.getAllByRole("option").map((o) => o.textContent ?? "");
}

test("Ctrl+K открывает палитру со всеми группами, Esc закрывает", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/p/1");
  await screen.findByRole("heading", { name: "стр:board" });
  expect(calls.some((c) => c.url === "/api/projects/1/tasks")).toBe(false);

  await user.keyboard("{Control>}k{/Control}");
  const dialog = await screen.findByRole("dialog", { name: "Поиск и команды" });
  const headings = () => [...dialog.querySelectorAll("[cmdk-group-heading]")].map((h) => h.textContent);
  await waitFor(() => expect(headings()).toEqual(["Перейти", "Проекты", "Задачи", "Действия"]));
  expect(options()).toEqual([
    // разделы, которых нет в меню владельца (там дерево проектов), затем то, что спрятано за переключателями и вкладками
    "Ждёт меня",
    "Доска",
    "Документы",
    "База знаний",
    "Все проекты",
    "Общая доска",
    "О проекте",
    "Исполнители",
    // низ меню: «Настройки» и каждая их вкладка
    "Расход",
    "Настройки",
    "Роли",
    "Модели",
    "Модель по сложности",
    "Движки",
    "Лимиты",
    "Уведомления",
    "Резервная копия",
    "Агенты",
    "Рейтинг",
    "Внешние ИИ",
    "Журнал",
    "alpha",
    "beta",
    "SPR-1-WEB-ADD_BUTTONКнопка сохранения",
    "SPR-1-API-FIX_LIMITЛимит запросов",
    "Новая задача",
    "Новая задача — подробно",
    "Новая страница базы знаний",
    "Подключить проект",
    "Тема: тёмная",
    "Тема: светлая",
    "Тема: как в системе",
    "Свернуть меню",
  ]);
  expect(calls.some((c) => c.url === "/api/projects/1/tasks")).toBe(true);
  expect(document.activeElement).toBe(within(dialog).getByRole("combobox"));

  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("Cmd+K на macOS; кнопка в меню открывает, после закрытия фокус на ней", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  api();
  const user = userEvent.setup();
  renderAt("/usage");
  await user.keyboard("{Control>}k{/Control}");
  expect(screen.queryByRole("dialog")).toBeNull();
  await user.keyboard("{Meta>}k{/Meta}");
  expect(await screen.findByRole("dialog", { name: "Поиск и команды" })).toBeTruthy();
  // без проекта: нет задач и «Новой задачи»
  expect(options()).not.toContain("Новая задача");
  expect(options()).not.toContain("Новый план");
  expect(options()).not.toContain("Новая страница базы знаний");
  expect(options()).not.toContain("Граф");
  expect(options()).not.toContain("Чат");
  expect(options()).not.toContain("Документы");
  expect(options()).not.toContain("Граф проекта");
  expect(options()).not.toContain("База знаний");
  expect(options()).not.toContain("История");
  expect(options()).not.toContain("Дерево");
  // пять разделов, ушедших в SPR-65, в палитре нет ни с проектом, ни без
  for (const gone of ["Сегодня", "Идеи", "Чат", "Граф", "Проект"]) expect(options()).not.toContain(gone);
  expect(screen.queryByText("Задачи")).toBeNull();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  const button = screen.getByRole("button", { name: "Поиск и команды" });
  expect(button.getAttribute("aria-keyshortcuts")).toBe("Meta+K");
  await user.click(button);
  expect(await screen.findByRole("dialog")).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(button));
});

test("палитра знает «Документы» и «О проекте» проекта и «Все проекты»; отдельных вкладок «Проекта» в ней нет", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1");
  await user.keyboard("{Control>}k{/Control}");
  for (const gone of ["История", "Дорожная карта", "Дерево"]) {
    expect(screen.queryByRole("option", { name: gone })).toBeNull();
  }
  await user.click(await screen.findByRole("option", { name: "Документы" }));
  expect(router.state.location.pathname).toBe("/p/1/docs");
  await user.keyboard("{Control>}k{/Control}");
  await user.click(await screen.findByRole("option", { name: "Все проекты" }));
  expect(router.state.location.pathname).toBe("/projects");
});

test("поиск раздела и Enter — переход, палитра закрыта", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1");
  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("dialog");
  await user.keyboard("Модели");
  // «Модель по сложности» тоже подходит, но точное совпадение — первым
  await waitFor(() => expect(options()[0]).toBe("Модели"));
  await user.keyboard("{Enter}");
  expect(router.state.location.pathname).toBe("/models");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await screen.findByRole("heading", { name: "стр:models" })).toBeTruthy();
});

test("палитра находит вкладки «Настроек», «Общую доску» и «Исполнителей» проекта", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1");
  await user.keyboard("{Control>}k{/Control}");
  await user.click(await screen.findByRole("option", { name: "Общая доска" }));
  expect(router.state.location.pathname).toBe("/board");
  await user.keyboard("{Control>}k{/Control}");
  await user.click(await screen.findByRole("option", { name: "Исполнители" }));
  expect(router.state.location.pathname).toBe("/p/1/agents");
  await user.keyboard("{Control>}k{/Control}");
  await user.click(await screen.findByRole("option", { name: "Настройки" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/roles"));
  await user.keyboard("{Control>}k{/Control}");
  await user.click(await screen.findByRole("option", { name: "Рейтинг" }));
  expect(router.state.location.pathname).toBe("/ratings");
});

test("«Лимиты» находятся в палитре, хотя в меню их нет — это вкладка «Настроек»", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1");
  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("dialog");
  await user.keyboard("Лимиты");
  await waitFor(() => expect(options()).toEqual(["Лимиты"]));
  await user.keyboard("{Enter}");
  expect(router.state.location.pathname).toBe("/limits");
});

test("задача из списка — по заголовку и по ID", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1");
  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("dialog");
  await user.keyboard("Лимит");
  await user.click(await screen.findByRole("option", { name: /SPR-1-API-FIX_LIMIT/ }));
  expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-1-API-FIX_LIMIT");

  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("dialog");
  await user.keyboard("SPR-1-WEB-ADD_BUTTON");
  await waitFor(() => expect(options()).toEqual(["SPR-1-WEB-ADD_BUTTONКнопка сохранения"]));
  await user.keyboard("{Enter}");
  expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-1-WEB-ADD_BUTTON");
});

test("точный ID задачи, которой нет в списке, — «Открыть задачу …»", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1");
  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("dialog");
  await screen.findByText("Задачи", { selector: "[cmdk-group-heading]" });
  await user.keyboard("spr-9-web-fix_old");
  await user.click(await screen.findByRole("option", { name: "Открыть задачу SPR-9-WEB-FIX_OLD" }));
  expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-9-WEB-FIX_OLD");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("«Новая задача», проект и «Подключить проект»", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1");
  await user.keyboard("{Control>}k{/Control}");
  await user.click(await screen.findByRole("option", { name: "Новая задача" }));
  expect(router.state.location.pathname).toBe("/p/1/tasks/quick");

  await user.keyboard("{Control>}k{/Control}");
  await user.click(await screen.findByRole("option", { name: "Новая задача — подробно" }));
  expect(router.state.location.pathname).toBe("/p/1/tasks/new");

  await user.keyboard("{Control>}k{/Control}");
  await user.click(await screen.findByRole("option", { name: "beta" }));
  expect(router.state.location.pathname).toBe("/p/2");

  await user.keyboard("{Control>}k{/Control}");
  await user.click(await screen.findByRole("option", { name: "Подключить проект" }));
  expect(router.state.location.pathname).toBe("/projects/new");
});

test("«Новый план» и «Идеи» из палитры ушли; адрес «Идеи» ведёт в «Ждёт меня», с проектом — на его доску", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1");
  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("option", { name: "Новая задача" });
  expect(screen.queryByRole("option", { name: "Новый план" })).toBeNull();
  await user.keyboard("Иде");
  expect(screen.queryByRole("option", { name: "Идеи" })).toBeNull();
  await user.keyboard("{Escape}");
  await router.navigate("/ideas?project=1&new=plan");
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1"));
  await router.navigate("/ideas");
  await waitFor(() => expect(router.state.location.pathname).toBe("/"));
});

test("«Новая страница базы знаний» ведёт на /p/1/kb/new", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1");
  await user.keyboard("{Control>}k{/Control}");
  await user.click(await screen.findByRole("option", { name: "Новая страница базы знаний" }));
  expect(router.state.location.pathname).toBe("/p/1/kb/new");
  expect(await screen.findByRole("heading", { name: "стр:kb-edit" })).toBeTruthy();
});

test("«Граф» и «Граф проекта» из палитры ушли; старый адрес графа ведёт в «Документы»", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1");
  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("option", { name: "Документы" });
  expect(screen.queryByRole("option", { name: "Граф" })).toBeNull();
  expect(screen.queryByRole("option", { name: "Граф проекта" })).toBeNull();
  await user.keyboard("{Escape}");
  await router.navigate("/p/1/kb/graph");
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/docs"));
});

test("смена темы из палитры применяется сразу", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/usage");
  expect(document.documentElement.dataset.theme).toBe("dark");
  await user.keyboard("{Control>}k{/Control}");
  await user.click(await screen.findByRole("option", { name: "Тема: светлая" }));
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(localStorage.getItem("sheberhana.theme")).toBe("light");
  expect(screen.getByRole("button", { name: "Тема" }).textContent).toBe("Тема: светлая");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("Cmd+B сворачивает меню: подписи пунктов — в aria и подсказке; «Свернуть меню» в палитре разворачивает", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/p/1");
  const sidebar = document.querySelector("[data-slot=sidebar]")!;
  expect(sidebar.getAttribute("data-state")).toBe("expanded");

  await user.keyboard("{Meta>}b{/Meta}");
  expect(sidebar.getAttribute("data-state")).toBe("collapsed");
  expect(localStorage.getItem("sheberhana.sidebar")).toBe("0");
  expect(screen.getByRole("button", { name: /^Развернуть меню/ })).toBeTruthy();

  // в свёрнутой панели — только значки с подсказками: внизу пункты, в дереве — значки проектов
  const footer = screen.getByRole("navigation", { name: "Расход и настройки" });
  const settings = within(footer).getByRole("link", { name: "Настройки" });
  await user.hover(settings);
  expect((await screen.findByRole("tooltip")).textContent).toContain("Настройки");
  const nav = screen.getByRole("navigation", { name: "Разделы" });
  await user.unhover(settings);
  await user.hover(await within(nav).findByRole("link", { name: "beta" }));
  await waitFor(() => expect(screen.getByRole("tooltip").textContent).toContain("beta"));

  await user.keyboard("{Control>}k{/Control}");
  await user.click(await screen.findByRole("option", { name: "Развернуть меню" }));
  expect(sidebar.getAttribute("data-state")).toBe("expanded");
});

test("«Люди» в палитре — только владельцу: человеку со своим входом пункта нет", async () => {
  const me = (kind: "owner" | "user") => ({
    actor: kind === "owner" ? { kind, user_id: 1, name: "Владелец" } : { kind, user_id: 2, name: "Аня" },
    user: null,
    projects: [],
  });
  const { calls } = mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": PROJECTS,
    "GET /api/me": me("user"),
    "GET /api/me/waiting": { user: { id: 2, name: "Аня", owner: false }, items: [], reminders: [], unread: 0 },
  });
  const user = userEvent.setup();
  const { unmount } = renderAt("/");
  await waitFor(() => expect(calls.some((c) => c.url === "/api/me")).toBe(true));
  await screen.findByRole("button", { name: /^Вы вошли: Аня/ });
  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("option", { name: "Ждёт меня" });
  // человеку со своим входом — ни «Людей», ни других вкладок «Настроек» (SPR-46-WEB-LOGIN)
  expect(options()).not.toContain("Люди");
  expect(options()).not.toContain("Журнал");
  expect(options()).not.toContain("Настройки");
  unmount();
  cleanup();

  mockApi({ "GET /api/health": HEALTH, "GET /api/projects": PROJECTS, "GET /api/me": me("owner") });
  const { router } = renderAt("/usage");
  await user.keyboard("{Control>}k{/Control}");
  await user.click(await screen.findByRole("option", { name: "Люди" }));
  expect(router.state.location.pathname).toBe("/people");
});
