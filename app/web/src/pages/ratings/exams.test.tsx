import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Exam, ExamItem } from "@sheberhana/shared";
import { json, mockApi, renderAt, sent } from "../../test/helpers.tsx";
import { complexityUsage, engineInfo, model, project } from "../../test/fixtures.ts";
import { examEstimate, examProgress } from "./exam-bits.ts";
import { optionLabels, pickOption, selectedValue } from "../../test/select.ts";

/** Пары [значение, подпись] пунктов выпадающего списка: открыть, прочитать, закрыть по Esc. */
async function optionPairs(user: ReturnType<typeof userEvent.setup>, field: HTMLElement): Promise<[string, string][]> {
  if (field.getAttribute("aria-expanded") !== "true") await user.click(field);
  const list = document.getElementById(field.getAttribute("aria-controls") ?? "")!;
  const pairs = within(list)
    .getAllByRole("option")
    .map((o): [string, string] => [o.getAttribute("data-option-value") ?? "", o.textContent?.trim() ?? ""]);
  await user.keyboard("{Escape}");
  return pairs;
}
const optionValues = async (user: ReturnType<typeof userEvent.setup>, field: HTMLElement) =>
  (await optionPairs(user, field)).map(([v]) => v);

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const MODELS = [
  model({ id: 1, model_id: "claude-sonnet-5-5", name: "Sonnet" }),
  model({ id: 2, model_id: "claude-haiku-5-5", name: "Haiku" }),
  model({ id: 3, provider: "openai", model_id: "gpt-x" }),
];
const PROJECTS = [project({ id: 1, name: "alpha" }), project({ id: 2, name: "beta" })];

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function item(over: Partial<ExamItem> = {}): ExamItem {
  return {
    id: 1,
    exam_id: 3,
    task_id: "SPR-1-WEB-ADD_X",
    title: "Сделать X",
    complexity: "normal",
    merged: "abc1234",
    status: "done",
    outcome: "done",
    outcome_text: "",
    check_ok: true,
    check_output: "",
    files_expected: 4,
    files_actual: 3,
    files_matched: 3,
    file_match: 0.75,
    size_ratio: 1.1,
    passed: true,
    tokens: 1000,
    cost_usd: 0.4,
    seconds: 125,
    error: "",
    started: "2026-11-30 12:00:00",
    finished: "2026-11-30 12:02:05",
    ...over,
  };
}

function exam(over: Partial<Exam> = {}): Exam {
  return {
    id: 3,
    project_id: 1,
    engine: "claude",
    model: "claude-sonnet-5-5",
    size: 3,
    complexity: null,
    budget_usd: 10,
    status: "running",
    reason: "",
    cost_usd: 1.25,
    started: "2026-11-30 12:00:00",
    finished: null,
    items: [
      item({ id: 1 }),
      item({ id: 2, task_id: "SPR-1-WEB-ADD_Y", title: "Сделать Y", complexity: "hard", passed: false, check_ok: false, check_output: "тест упал", file_match: 0.5, files_matched: 2, cost_usd: 0.85, seconds: 300 }),
      item({ id: 3, task_id: "SPR-1-WEB-ADD_Z", title: "Сделать Z", status: "pending", outcome: null, check_ok: null, file_match: null, passed: false, cost_usd: 0, seconds: 0, started: null, finished: null }),
    ],
    summary: [
      { engine: "claude", model: "claude-sonnet-5-5", complexity: "normal", passed: 1, total: 1, avg_cost_usd: 0.4, avg_seconds: 125 },
      { engine: "claude", model: "claude-sonnet-5-5", complexity: "hard", passed: 0, total: 1, avg_cost_usd: 0.85, avg_seconds: 300 },
    ],
    ...over,
  };
}

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/roles": [],
    "GET /api/ratings": [],
    "GET /api/projects": PROJECTS,
    "GET /api/models": MODELS,
    "GET /api/engines": [engineInfo({ name: "claude" }), engineInfo({ name: "codex" }), engineInfo({ name: "gemini", installed: false })],
    "GET /api/projects/1/exams": [exam()],
    "GET /api/projects/2/exams": [],
    "GET /api/usage/complexity": complexityUsage(),
    ...over,
  });
}

test("оценка и ход: средняя цена задачи сложности × число задач; прогнанные из всех", () => {
  const usage = complexityUsage({
    rows: [
      { level: "easy", tasks: 2, closed_tasks: 2, first_try_tasks: 2, first_try_share: 1, escalated_tasks: 0, runs: 2, tokens: 10, cost_usd: 0.5 },
      { level: "normal", tasks: 4, closed_tasks: 3, first_try_tasks: 2, first_try_share: 0.67, escalated_tasks: 1, runs: 6, tokens: 10, cost_usd: 1.5 },
    ],
  });
  expect(examEstimate(usage, "normal", 10)).toEqual({ avg: 0.375, total: 3.75 });
  expect(examEstimate(usage, "", 6)?.total).toBeCloseTo(2);
  expect(examEstimate(usage, "hard", 10)).toBeNull();
  expect(examEstimate(undefined, "", 10)).toBeNull();
  expect(examProgress(exam())).toBe("2 из 3");
});

test("рейтинг: список экзаменов проекта — модель, ход, потрачено, ссылка на экзамен; смена проекта — пусто", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/ratings");
  const block = await screen.findByRole("region", { name: "Экзамены моделей" });
  const line = await within(block).findByRole("listitem", { name: "Экзамен №3: Sonnet" });
  expect(line.textContent).toContain("идёт");
  expect(line.textContent).toContain("2 из 3");
  expect(line.textContent).toContain("$1.25");
  expect(within(line).getByRole("link").getAttribute("href")).toBe("/ratings/exams/3");

  await pickOption(user, within(block).getByLabelText("Проект экзаменов"), "beta");
  expect(await within(block).findByText("Экзаменов пока нет")).toBeTruthy();
  expect(sent(calls, "GET", "/api/projects/2/exams")).toHaveLength(1);
});

test("рейтинг: ошибка списка экзаменов показана с «Повторить»; без проектов — пояснение и кнопка выключена", async () => {
  api({ "GET /api/projects/1/exams": () => json({ error: "internal", message: "база занята" }, 500) });
  renderAt("/ratings");
  const block = await screen.findByRole("region", { name: "Экзамены моделей" });
  expect(await within(block).findByText("база занята")).toBeTruthy();
  expect(within(block).getByRole("button", { name: "Повторить" })).toBeTruthy();
  cleanup();

  api({ "GET /api/projects": [] });
  renderAt("/ratings");
  const empty = await screen.findByRole("region", { name: "Экзамены моделей" });
  expect(await within(empty).findByText("Нет проектов")).toBeTruthy();
  expect((within(empty).getByRole("button", { name: "Экзамен модели" }) as HTMLButtonElement).disabled).toBe(true);
});

test("форма: оценка «≈ N задач × средняя цена», проверка полей, запуск уходит на сервис и открывает экзамен", async () => {
  const started = exam({ id: 9, items: [], summary: [], cost_usd: 0 });
  const { calls } = api({
    "POST /api/projects/1/exams": () => json(started, 201),
    "GET /api/exams/9": started,
  });
  const user = userEvent.setup();
  const { router } = renderAt("/ratings");
  await user.click(await screen.findByRole("button", { name: "Экзамен модели" }));
  const form = await screen.findByRole("form", { name: "Экзамен модели" });
  const f = within(form);

  // движки — только установленные; модели — выбранного движка
  expect(await optionValues(user, f.getByLabelText("Движок"))).toEqual(["claude", "codex"]);
  expect(await optionLabels(user, f.getByLabelText("Модель"))).toEqual(["Sonnet", "Haiku"]);
  expect(selectedValue(f.getByLabelText("Проект"))).toBe("1");

  // оценка: 10 задач × ($1.50 / 4 задачи) = $3.75
  const estimate = f.getByRole("status", { name: "Оценка расхода" });
  await waitFor(() => expect(estimate.textContent).toContain("≈ 10 задач × $0.38 = $3.75"));
  await pickOption(user, f.getByLabelText("Сложность задач"), "hard");
  await waitFor(() => expect(estimate.textContent).toContain("Оценки нет"));
  await pickOption(user, f.getByLabelText("Сложность задач"), "normal");
  await user.clear(f.getByLabelText("Число задач"));
  await user.type(f.getByLabelText("Число задач"), "20");
  await waitFor(() => expect(estimate.textContent).toContain("≈ 20 задач × $0.38 = $7.50"));

  // потолок ниже оценки — предупреждение; неверные значения не отправляются
  await user.clear(f.getByLabelText("Потолок расхода, $"));
  await user.type(f.getByLabelText("Потолок расхода, $"), "5");
  expect(estimate.textContent).toContain("Оценка выше потолка");
  await user.clear(f.getByLabelText("Число задач"));
  await user.type(f.getByLabelText("Число задач"), "3");
  await user.click(f.getByRole("button", { name: "Запустить экзамен" }));
  expect(await f.findByText("Целое число от 5 до 30")).toBeTruthy();
  expect(sent(calls, "POST", "/api/projects/1/exams")).toHaveLength(0);

  await user.clear(f.getByLabelText("Число задач"));
  await user.type(f.getByLabelText("Число задач"), "20");
  await pickOption(user, f.getByLabelText("Модель"), "claude-haiku-5-5");
  await user.click(f.getByRole("button", { name: "Запустить экзамен" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/ratings/exams/9"));
  expect(sent(calls, "POST", "/api/projects/1/exams")[0]?.body).toEqual({
    engine: "claude",
    model: "claude-haiku-5-5",
    size: 20,
    budget_usd: 5,
    complexity: "normal",
  });
});

test("форма: отказ сервиса показан в окне, окно не закрывается", async () => {
  api({ "POST /api/projects/1/exams": () => json({ error: "conflict", message: "экзамен уже идёт" }, 409) });
  const user = userEvent.setup();
  const { router } = renderAt("/ratings");
  await user.click(await screen.findByRole("button", { name: "Экзамен модели" }));
  const form = await screen.findByRole("form", { name: "Экзамен модели" });
  await user.click(within(form).getByRole("button", { name: "Запустить экзамен" }));
  expect(await within(form).findByText("экзамен уже идёт")).toBeTruthy();
  expect(router.state.location.pathname).toBe("/ratings");
});

test("страница экзамена: таблица задач со ссылками на исходные задачи и сводка по сложности", async () => {
  api({ "GET /api/exams/3": exam() });
  renderAt("/ratings/exams/3");
  expect(await screen.findByRole("heading", { level: 1, name: "Экзамен №3 · Sonnet" })).toBeTruthy();
  const facts = screen.getByLabelText("Экзамен");
  expect(facts.textContent).toContain("2 из 3");
  expect(facts.textContent).toContain("$1.25 из $10.00");
  await waitFor(() => expect(within(facts).getByRole("link", { name: "alpha" }).getAttribute("href")).toBe("/p/1"));

  const tasks = screen.getByRole("table", { name: "Задачи экзамена" });
  const x = within(tasks).getByRole("row", { name: "SPR-1-WEB-ADD_X" });
  expect(within(x).getByRole("link", { name: /Сделать X/ }).getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-ADD_X");
  expect(x.textContent).toContain("прошла");
  expect(x.textContent).toContain("прошёл");
  expect(x.textContent).toContain("75% · 3 из 4");
  expect(x.textContent).toContain("$0.40");
  expect(x.textContent).toContain("2 мин 05 с");
  const y = within(tasks).getByRole("row", { name: "SPR-1-WEB-ADD_Y" });
  expect(y.textContent).toContain("не прошла");
  expect(y.textContent).toContain("check упал");
  expect(y.textContent).toContain("упал");
  const z = within(tasks).getByRole("row", { name: "SPR-1-WEB-ADD_Z" });
  expect(z.textContent).toContain("ждёт");
  expect(z.textContent).not.toContain("$");

  const summary = screen.getByRole("table", { name: "Сводка по сложности" });
  const rows = within(summary).getAllByRole("row").slice(1).map((r) => r.textContent);
  expect(rows[0]).toContain("обычная");
  expect(rows[0]).toContain("1 из 1");
  expect(rows[0]).toContain("$0.40");
  expect(rows[1]).toContain("сложная");
  expect(rows[1]).toContain("0 из 1");
});

test("страница экзамена: «Остановить» у идущего — с подтверждением; после остановки кнопки нет, причина видна", async () => {
  const stopped = exam({ status: "stopped", reason: "остановлен владельцем", finished: "2026-11-30 12:10:00" });
  const { calls } = api({ "GET /api/exams/3": exam(), "POST /api/exams/3/stop": stopped });
  const user = userEvent.setup();
  renderAt("/ratings/exams/3");
  await user.click(await screen.findByRole("button", { name: "Остановить" }));
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Остановить" }));
  await waitFor(() => expect(sent(calls, "POST", "/api/exams/3/stop")).toHaveLength(1));
  expect(await screen.findByText(/остановлен владельцем/)).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Остановить" })).toBeNull());
});

test("страница экзамена: нет такого экзамена — ошибка с текстом сервиса", async () => {
  api({ "GET /api/exams/77": () => json({ error: "not_found", message: "Экзамен 77 не найден" }, 404) });
  renderAt("/ratings/exams/77");
  expect(await screen.findByText("Экзамен 77 не найден")).toBeTruthy();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Экзамен №77");
  expect(screen.getByRole("navigation", { name: "Путь" }).querySelector("a")?.getAttribute("href")).toBe("/ratings");
});
