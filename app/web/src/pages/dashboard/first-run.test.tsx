import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt, sent } from "../../test/helpers.tsx";
import { dashboard, project } from "../../test/fixtures.ts";

// Первый запуск: пустая главная — демо-проект, свой проект и движки машины (FirstRun.tsx).

vi.mock("./overview/DashboardOverview.tsx", () => ({
  ANCHOR: { waiting: "dashboard-waiting", agents: "dashboard-agents" },
}));
vi.mock("./attention/AttentionList.tsx", () => ({ AttentionList: () => <div>блок:attention</div> }));

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const EMPTY = dashboard({ projects: [], totals: { ...dashboard().totals, projects: 0, working: 0, agents: 0 } });
const ENGINES = [
  { name: "antigravity", installed: false, message: "agy не найден" },
  { name: "claude", installed: true, version: "2.1.325" },
  { name: "claude-api", installed: false, message: "нет ключа" },
  { name: "codex", installed: false, message: "codex не найден" },
  { name: "qwen", installed: false },
];
const DEMO = {
  project: project({ id: 7, name: "Демо: hello-sheberhana", path: "/Users/u/sheberhana-demo" }),
  task_id: "SPR-1-DEMO-TITLE_CASE",
  created: true,
  runner: "task-1",
};

function api(routes: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [],
    "GET /api/dashboard": EMPTY,
    "GET /api/engines": ENGINES,
    "POST /api/projects/demo": () => json(DEMO, 201),
    ...(routes as Record<string, never>),
  });
}

test("нет проектов: демо-проект и свой проект рядом, движки машины — без claude-api и подделок", async () => {
  api();
  renderAt("/");
  expect(await screen.findByRole("button", { name: "Попробовать на демо-проекте" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Подключить проект" }).getAttribute("href")).toBe("/projects/new");
  const list = await screen.findByRole("list", { name: "Движки" });
  const items = within(list).getAllByRole("listitem").map((li) => li.textContent);
  expect(items).toEqual(["Gemini (Antigravity) не установлен", "Claude Code 2.1.325", "Codex не установлен", "Qwen не установлен"]);
  expect(screen.queryByTestId("claude-missing")).toBeNull();
  expect(screen.queryByText("блок:attention")).toBeNull();
});

test("«Попробовать на демо-проекте»: POST с языком сайта и переход к пробной задаче", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  const { router } = renderAt("/");
  await user.click(await screen.findByRole("button", { name: "Попробовать на демо-проекте" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/7/tasks/SPR-1-DEMO-TITLE_CASE"));
  expect(sent(calls, "POST", "/api/projects/demo").map((c) => c.body)).toEqual([{ lang: "ru" }]);
});

test("демо: агент не запущен (warning) — всё равно переход к задаче; ошибка сервиса — остаёмся на главной", async () => {
  api({ "POST /api/projects/demo": () => json({ ...DEMO, runner: undefined, warning: "мало памяти" }, 201) });
  const user = userEvent.setup();
  const { router } = renderAt("/");
  await user.click(await screen.findByRole("button", { name: "Попробовать на демо-проекте" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/7/tasks/SPR-1-DEMO-TITLE_CASE"));
  cleanup();
  vi.unstubAllGlobals();
  api({ "POST /api/projects/demo": () => json({ error: "conflict", message: "папки заняты" }, 409) });
  const second = renderAt("/");
  await user.click(await screen.findByRole("button", { name: "Попробовать на демо-проекте" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Попробовать на демо-проекте" }).hasAttribute("disabled")).toBe(false));
  expect(second.router.state.location.pathname).toBe("/");
});

test("claude не установлен: есть другие движки — подсказка мягкая; нет ни одного — «агентам нечем работать»", async () => {
  api({ "GET /api/engines": ENGINES.map((e) => (e.name === "claude" ? { name: "claude", installed: false } : e.name === "codex" ? { ...e, installed: true, version: "0.9" } : e)) });
  renderAt("/");
  expect((await screen.findByTestId("claude-missing")).textContent).toMatch(/^Claude Code не найден: агенты возьмут другие движки/);
  expect(screen.queryByRole("button", { name: "Проверить вход в Claude" })).toBeNull();
  cleanup();
  vi.unstubAllGlobals();
  api({ "GET /api/engines": ENGINES.map((e) => ({ name: e.name, installed: false })) });
  renderAt("/");
  expect((await screen.findByTestId("claude-missing")).textContent).toMatch(/^Агентам нечем работать: поставьте Claude Code/);
});

test("«Проверить вход в Claude»: ответил — можно начинать; не ответил — причина", async () => {
  const { calls } = api({ "POST /api/engines/claude/ping": { name: "claude", ok: true, message: "pong", seconds: 2 } });
  const user = userEvent.setup();
  renderAt("/");
  await user.click(await screen.findByRole("button", { name: "Проверить вход в Claude" }));
  expect((await screen.findByTestId("claude-ping")).textContent).toBe("Claude отвечает — можно начинать");
  expect(sent(calls, "POST", "/api/engines/claude/ping")).toHaveLength(1);
  cleanup();
  vi.unstubAllGlobals();
  api({ "POST /api/engines/claude/ping": { name: "claude", ok: false, message: "Not logged in", seconds: 1 } });
  renderAt("/");
  await user.click(await screen.findByRole("button", { name: "Проверить вход в Claude" }));
  expect((await screen.findByTestId("claude-ping")).textContent).toBe("Claude не ответил: Not logged in");
});
