import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { STARTUP_ROLES, type RatingRow, type RatingStats } from "@sheberhana/shared";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
import { task } from "../../test/fixtures.ts";
import { bestKeys } from "./RatingsPage.tsx";
import { pickOption } from "../../test/select.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const ROLES = STARTUP_ROLES.map((r, i) => ({ ...r, id: i + 1, builtin: true, position: i + 1 }));

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const stats = (over: Partial<RatingStats> = {}): RatingStats => ({
  tasks: 4,
  first_time: 3,
  avg_returns: 0.5,
  holds: 0,
  check_failed: 0,
  avg_seconds: 125,
  avg_cost_usd: 1.5,
  owner_stars: 4.5,
  owner_count: 2,
  reviewer_stars: null,
  reviewer_count: 0,
  ...over,
});

function row(over: Partial<RatingRow> & { key: string; label: string }): RatingRow {
  return {
    kind: "agent",
    agent_id: 3,
    role: "techlead",
    role_title: "Техлид",
    engine: "claude",
    model: "claude-opus-5-5",
    model_name: "Opus",
    by_complexity: {},
    ...stats(),
    ...over,
  };
}

const ROWS: RatingRow[] = [
  row({ key: "agent:3", label: "Техлид · Fable", agent_id: 3, tasks: 4, first_time: 2 }),
  row({ key: "agent:4", label: "Техлид · Opus", agent_id: 4, tasks: 5, first_time: 5 }),
  row({ key: "model:claude:claude-sonnet-5-5", label: "Sonnet (без агента)", kind: "model", agent_id: null, role: null, role_title: null, owner_stars: null, owner_count: 0 }),
  row({ key: "model:claude:claude-haiku-5-5", label: "Haiku (без агента)", kind: "model", agent_id: null, role: null, role_title: null, tasks: 1, first_time: 1 }),
];

function api(rows: unknown) {
  // блок экзаменов на этой же странице проверяется в exams.test.tsx — здесь проектов нет, и он пуст
  return mockApi({ "GET /api/health": HEALTH, "GET /api/roles": ROLES, "GET /api/ratings": rows, "GET /api/projects": [], "GET /api/models": [] });
}

test("группы по ролям, в конце «Без агента»; лучший по «с первого раза» помечен", async () => {
  api(ROWS);
  renderAt("/ratings");
  const lead = await screen.findByRole("region", { name: "Техлид" });
  expect(within(lead).getByRole("row", { name: "Техлид · Opus" }).textContent).toContain("лучший");
  expect(within(lead).getByRole("row", { name: "Техлид · Fable" }).textContent).not.toContain("лучший");
  expect(within(lead).getAllByLabelText("Звёзды владельца: 4.5 из 5, оценок 2")).toHaveLength(2);
  const anon = screen.getByRole("region", { name: "Без агента" });
  expect(within(anon).getByRole("row", { name: "Sonnet (без агента)" })).toBeTruthy();
  expect(within(anon).getByRole("row", { name: "Haiku (без агента)" })).toBeTruthy();
  // группы рейтинга; блок «Экзамены моделей» ниже таблицы — не группа
  const table = screen.getByRole("table", { name: "Рейтинг агентов" });
  const titles = within(table).getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
  expect(titles).toEqual(["Техлид", "Без агента"]);
});

test("bestKeys: нужно ≥ 3 влитых и с кем сравнить", () => {
  expect(bestKeys([ROWS[0]!, ROWS[1]!])).toEqual(new Set(["agent:4"]));
  expect(bestKeys([ROWS[0]!, ROWS[3]!])).toEqual(new Set());
});

test("пустое состояние с пояснением", async () => {
  api([]);
  renderAt("/ratings");
  expect(await screen.findByText("Оценок пока нет")).toBeTruthy();
  expect(screen.getByText(/страница «Исполнители»/).textContent).toContain("Без агента");
});

test("фильтры периода и сложности уходят в запрос", async () => {
  const { calls } = api(ROWS);
  const user = userEvent.setup();
  renderAt("/ratings");
  await screen.findByRole("region", { name: "Техлид" });
  expect(calls.some((c) => c.url === "/api/ratings?days=30")).toBe(true);
  await pickOption(user, screen.getByLabelText("Период"), "7 дней");
  await waitFor(() => expect(calls.some((c) => c.url === "/api/ratings?days=7")).toBe(true));
  await pickOption(user, screen.getByLabelText("Период"), "всё время");
  await waitFor(() => expect(calls.some((c) => c.url === "/api/ratings?days=0")).toBe(true));
  await pickOption(user, screen.getByLabelText("Сложность"), "сложные");
  await waitFor(() => expect(calls.some((c) => c.url === "/api/ratings?days=0&complexity=hard")).toBe(true));
});

test("сортировка по столбцу меняет порядок строк", async () => {
  api(ROWS);
  const user = userEvent.setup();
  renderAt("/ratings");
  const lead = await screen.findByRole("region", { name: "Техлид" });
  const order = () => within(lead).getAllByRole("row").map((r) => r.getAttribute("aria-label"));
  expect(order()).toEqual(["Техлид · Fable", "Техлид · Opus"]);
  await user.click(screen.getByRole("button", { name: "Влито" }));
  expect(order()).toEqual(["Техлид · Opus", "Техлид · Fable"]);
  await user.click(screen.getByRole("button", { name: "Влито" }));
  expect(order()).toEqual(["Техлид · Fable", "Техлид · Opus"]);
});

// --- задача: звёзды с клавиатуры

const ID = "SPR-1-WEB-ADD_X";
const MERGED = { ...task({ id: ID, status: "done", merged: "2026-11-26 12:00" }), body: "", events: [] };

test("влитая задача: четыре звезды с клавиатуры, оценка уходит и рейтинг обновляется", async () => {
  let rated = false;
  const { calls } = mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [],
    [`GET /api/projects/1/tasks/${ID}`]: MERGED,
    [`GET /api/projects/1/tasks/${ID}/rating`]: () =>
      json(rated ? [{ id: 1, project_id: 1, task_id: ID, by_kind: "owner", by_name: "owner", stars: 4, text: "мелочи", time: "2026-11-26 12:30:00", agent_id: null, engine: "claude", model: "claude-sonnet-5-5" }] : []),
    [`GET /api/projects/1/runs`]: [
      { run: { id: 1, project_id: 1, task_id: ID, agent: "dev-1", role: "worker", engine: "claude", model: "claude-sonnet-5-5", started: "2026-11-26 11:00:00", status: "done", exit_code: 0, seconds: 60 }, usage: null },
    ],
    [`POST /api/projects/1/tasks/${ID}/rating`]: () => {
      rated = true;
      return json({ id: 1, project_id: 1, task_id: ID, by_kind: "owner", by_name: "owner", stars: 4, text: "", time: "2026-11-26 12:30:00", agent_id: null, engine: "claude", model: "" });
    },
  });
  const user = userEvent.setup();
  const { client } = renderAt(`/p/1/tasks/${ID}`);
  const group = await screen.findByRole("radiogroup", { name: "Оценка владельца" });
  expect(within(group).getAllByRole("radio")).toHaveLength(5);
  expect((await screen.findByText(/Делал:/)).textContent).toContain("sonnet");
  await user.tab(); // доходим до первой звезды
  const first = within(group).getByRole("radio", { name: "1 звезда" });
  first.focus();
  await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
  expect(document.activeElement).toBe(within(group).getByRole("radio", { name: "4 звезды" }));
  await user.keyboard("{Enter}");
  await waitFor(() => expect(calls.find((c) => c.method === "POST")?.body).toEqual({ stars: 4 }));
  await waitFor(() => expect(within(group).getByRole("radio", { name: "4 звезды" }).getAttribute("aria-checked")).toBe("true"));
  expect(client.getQueryData(["ratings", "task", 1, ID])).toHaveLength(1);
});

test("несмерженная задача: блока оценки нет", async () => {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [],
    [`GET /api/projects/1/tasks/${ID}`]: { ...MERGED, merged: undefined },
    [`GET /api/projects/1/runs`]: [],
  });
  renderAt(`/p/1/tasks/${ID}`);
  await screen.findByRole("heading", { name: new RegExp(ID) });
  expect(screen.queryByText("Оцените работу")).toBeNull();
});

// --- страница агента

test("страница агента: блок «Оценка» с цифрами и последними задачами", async () => {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/agents/3": { id: 3, name: "dev-1", role: "worker", engine: "claude", allowed_commands: [] },
    "GET /api/models": [],
    "GET /api/roles": ROLES,
    "GET /api/usage": { total: { runs: 0, tokens: 0, output: 0, cost_usd: 0, seconds: 0 }, failed: 0, rows: [] },
    "GET /api/ratings/agents/3": {
      row: ROWS[0],
      tasks: [
        { project_id: 1, task_id: ID, title: "Сделать X", complexity: "normal", merged: "2026-11-26 12:00", first_time: true, returns: 0, summary: "", owner_stars: 5, reviewer_stars: 4 },
      ],
    },
  });
  renderAt("/agents/3");
  const block = await screen.findByRole("region", { name: "Оценка" });
  await within(block).findByText("Сделать X");
  expect(within(block).getByText("50%")).toBeTruthy();
  const link = within(block).getByRole("link", { name: "Сделать X" });
  expect(link.getAttribute("href")).toBe(`/p/1/tasks/${ID}`);
  expect(within(block).getAllByLabelText(/Звёзды владельца: 5.0 из 5/).length).toBe(1);
});
