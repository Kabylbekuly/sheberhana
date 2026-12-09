import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
import { attentionItem, dashboard, project } from "../../test/fixtures.ts";
import { ownerTodosKeys } from "../../api/owner-todos.ts";

vi.mock("./overview/DashboardOverview.tsx", () => ({
  ANCHOR: { waiting: "dashboard-waiting", agents: "dashboard-agents" },
}));
// заглушка показывает и то, что страница отдаёт для «всё пусто»
vi.mock("./attention/AttentionList.tsx", () => ({
  AttentionList: ({ empty }: { empty?: React.ReactNode }) => (
    <div>
      блок:attention<div data-testid="empty-slot">{empty}</div>
    </div>
  ),
}));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const LIVE = {
  project_id: 1,
  project_name: "alpha",
  runner: "dev-1",
  task_id: "SPR-1-WEB-ADD_X",
  task_title: "Сделать X",
  since: "2026-11-26 10:00:00",
  label: "Фронтенд · Sonnet",
  agent_id: 1,
  role: null,
};
const HOME = {
  date: "2026-11-26",
  project_id: null,
  today: { created: 0, taken: 0, merged: 0, held: 0, returned: 0 },
  yesterday: { created: 0, taken: 0, merged: 0, held: 0, returned: 0 },
  days: Array.from({ length: 14 }, (_, i) => ({ date: `2026-11-${String(13 + i).padStart(2, "0")}`, merged: 0, returned: 0, avg_minutes: 0, cost_usd: 0 })),
  live: [] as unknown[],
  top_agents: [],
  usage_today: { cost_usd: 0, tokens: 0 },
  usage_14d: { cost_usd: 0, tokens: 0 },
};

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const AUTOPILOT = { enabled: false, plan_max: 8, hourly_max: 20, disabled_reason: "" };

function api(dash: unknown = dashboard(), items: unknown[] = [attentionItem()], home: unknown = HOME) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    "GET /api/dashboard": dash,
    "GET /api/dashboard/attention": { items },
    "GET /api/dashboard/home": home,
    "GET /api/projects/1/autopilot": AUTOPILOT,
    "GET /api/autopilot/actions": [],
    "GET /api/owner-todos": [],
    "GET /api/engines": [],
  });
}

test("заголовок «Ждёт меня», список решений и строка «кто работает»; лишних блоков нет", async () => {
  const { calls } = api();
  const { router } = renderAt("/");
  expect(await screen.findByRole("heading", { level: 1, name: "Ждёт меня" })).toBeTruthy();
  const list = await screen.findByText("блок:attention");
  const line = await screen.findByTestId("working-line");
  expect(list.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(line.textContent).toBe("Сейчас никто не работает");
  expect(screen.queryByRole("button", { name: "Вся лента" })).toBeNull();
  expect(screen.queryByRole("heading", { name: /расход|14 дней|топ агентов|лента решений/i })).toBeNull();
  expect(calls.filter((c) => c.url === "/api/dashboard")).toHaveLength(1);
  expect(router.state.location.pathname).toBe("/");
});

test("строка «кто работает» называет исполнителей и их задачи", async () => {
  api(dashboard(), [attentionItem()], { ...HOME, live: [LIVE] });
  renderAt("/");
  const line = await screen.findByTestId("working-line");
  await waitFor(() => expect(line.textContent).toBe("Сейчас работают: Фронтенд · Sonnet — SPR-1-WEB-ADD_X"));
});

test("строка «кто работает»: ошибка загрузки показана текстом", async () => {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    "GET /api/dashboard": dashboard(),
    "GET /api/dashboard/attention": { items: [] },
    "GET /api/dashboard/home": () => json({ error: "boom", message: "нет" }, 500),
    "GET /api/projects/1/autopilot": AUTOPILOT,
    "GET /api/autopilot/actions": [],
    "GET /api/owner-todos": [],
  });
  renderAt("/");
  await waitFor(() => expect(screen.getByTestId("working-line").textContent).toBe("Не удалось узнать, кто работает"), { timeout: 5000 });
});

test("«Ждёт меня» имеет якорь для плиток", async () => {
  api();
  renderAt("/");
  const waiting = await screen.findByText("блок:attention");
  expect(waiting.parentElement?.id).toBe("dashboard-waiting");
});

test("всё пусто — одна строка «Всё решено»", async () => {
  api(dashboard(), []);
  renderAt("/");
  const slot = await screen.findByTestId("empty-slot");
  expect(slot.textContent).toBe("Всё решено");
});

test("«Дела владельца»: открытые пункты показаны между «Ждёт меня» и строкой «кто работает»", async () => {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    "GET /api/dashboard": dashboard(),
    "GET /api/dashboard/attention": { items: [] },
    "GET /api/dashboard/home": HOME,
    "GET /api/projects/1/autopilot": AUTOPILOT,
    "GET /api/autopilot/actions": [],
    "GET /api/owner-todos": [
      { id: 1, project_id: 1, task_id: null, text: "Оплатить домен", created: "2026-12-08 10:00:00", done_at: null, done_by: null },
    ],
    "GET /api/engines": [],
  });
  renderAt("/");
  const section = await screen.findByTestId("owner-todos");
  expect(within(section).getByText("Оплатить домен")).toBeTruthy();
  expect(within(section).getByRole("button", { name: "Сделано" })).toBeTruthy();
  const line = screen.getByTestId("working-line");
  expect(section.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("«Дела владельца»: пустой список — блока нет", async () => {
  api();
  const { client } = renderAt("/");
  await screen.findByTestId("working-line");
  await waitFor(() => expect(client.getQueryState(ownerTodosKeys.ownerTodos())?.status).toBe("success"));
  expect(screen.queryByTestId("owner-todos")).toBeNull();
  expect(screen.queryByText("Дела владельца")).toBeNull();
});

test("заголовок вкладки — «Ждёт меня — SHEBERHANA»", async () => {
  api();
  renderAt("/");
  await screen.findByText("блок:attention");
  await waitFor(() => expect(document.title).toBe("Ждёт меня — SHEBERHANA"));
});

test("загрузка — состояние загрузки, блоков нет", async () => {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [],
    "GET /api/dashboard/attention": { items: [] },
    "GET /api/dashboard": () => new Promise<Response>(() => {}),
  });
  renderAt("/");
  expect(await screen.findByText("загружаю панель…")).toBeTruthy();
  expect(screen.queryByText("блок:attention")).toBeNull();
});

test("нет проектов — одна подсказка «Подключите первый проект» с кнопкой", async () => {
  api(dashboard({ projects: [], totals: { ...dashboard().totals, projects: 0, working: 0, agents: 0 } }));
  const user = userEvent.setup();
  const { router } = renderAt("/");
  expect(await screen.findByText("Подключите первый проект")).toBeTruthy();
  expect(screen.queryByText("блок:attention")).toBeNull();
  expect(screen.queryByTestId("working-line")).toBeNull();
  const link = screen.getByRole("link", { name: "Подключить проект" });
  expect(link.getAttribute("href")).toBe("/projects/new");
  await user.click(link);
  expect(router.state.location.pathname).toBe("/projects/new");
});

test("ошибка — сообщение и «Повторить» запрашивает снова", async () => {
  let fail = true;
  const { calls } = mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    "GET /api/dashboard/attention": { items: [] },
    "GET /api/dashboard/home": HOME,
    "GET /api/projects/1/autopilot": AUTOPILOT,
    "GET /api/autopilot/actions": [],
    "GET /api/owner-todos": [],
    "GET /api/dashboard": () => (fail ? json({ error: "boom", message: "база недоступна" }, 500) : json(dashboard())),
  });
  const user = userEvent.setup();
  renderAt("/");
  expect(await screen.findByText("Не удалось загрузить панель")).toBeTruthy();
  expect(screen.getByText(/база недоступна/)).toBeTruthy();
  expect(screen.queryByText("блок:attention")).toBeNull();
  fail = false;
  await user.click(screen.getByRole("button", { name: "Повторить" }));
  expect(await screen.findByText("блок:attention")).toBeTruthy();
  await waitFor(() => expect(calls.filter((c) => c.url === "/api/dashboard")).toHaveLength(2));
});
