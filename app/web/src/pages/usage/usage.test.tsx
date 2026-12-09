import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PlanUsage, UsageOverview } from "@sheberhana/shared";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
import { agent, complexityUsage, project, task, usageLimit } from "../../test/fixtures.ts";
import { optionLabels, pickOption } from "../../test/select.ts";

const PLAN_USAGE: PlanUsage = {
  now: "2026-12-09 12:00:00",
  fetched_at: "2026-12-09 11:59:00",
  refreshing: false,
  threshold_pct: 90,
  providers: [
    {
      engine: "claude",
      status: "ok",
      max_pct: 52,
      as_of: "2026-12-09 11:59:00",
      windows: [{ id: "seven_day", minutes: 10080, used_pct: 52, resets_at: "2026-12-11 17:00:00", source: "cli" }],
    },
  ],
  stats: { days: 7, runs: 10, seconds: 240, merged: 3 },
};

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const PROJECTS = [project({ id: 1, name: "alpha" }), project({ id: 2, name: "beta", path: "/work/beta" })];

const row = (key: string, over: Record<string, number> = {}) => ({
  key,
  runs: 1,
  tokens: 1000,
  output: 200,
  cost_usd: 1,
  week_pct: 10,
  seconds: 60,
  ...over,
});

const SUMMARY = {
  total: { runs: 5, tokens: 1_200_000, output: 35_000, cost_usd: 3.5, week_pct: 20, seconds: 3725 },
  failed: 2,
  rows: [
    row("SPR-1-WEB-B", { runs: 3, week_pct: 15, tokens: 900_000 }),
    row("SPR-1-WEB-A", { runs: 2, week_pct: 5, tokens: 300_000 }),
  ],
  limits: [usageLimit()],
};

const OVERVIEW: UsageOverview = {
  period: "week",
  total: SUMMARY.total,
  failed: 2,
  limits: [usageLimit()],
  days: [{ day: "2026-12-07", runs: 5, tokens: 1_200_000, cost_usd: 3.5 }],
  reconcile_available: false,
};

/** Дождаться таблицы разреза. */
const ready = () => screen.findByRole("table");

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const AGENTS = [agent({ id: 3, name: "reviewer-1" }), agent({ id: 4, name: "coder" })];

const TASKS = [
  task({ id: "SPR-1-WEB-B", project_id: 1, title: "Шапка сайта", area: "WEB" }),
  task({ id: "SPR-1-WEB-A", project_id: 1, title: "Таблица расхода", area: "WEB" }),
];

function api(
  usage: unknown = SUMMARY,
  cx: unknown = complexityUsage(),
  tasks: unknown = TASKS,
  reconcile: unknown = { available: false },
  extra: Record<string, unknown> = {},
  overview: unknown = OVERVIEW,
) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": PROJECTS,
    "GET /api/agents": AGENTS,
    "GET /api/tasks": tasks,
    "GET /api/projects/1/tasks": tasks,
    "GET /api/usage": usage,
    "GET /api/usage/overview": overview,
    "GET /api/plan-usage": PLAN_USAGE,
    "GET /api/usage/complexity": cx,
    "GET /api/usage/reconcile": reconcile,
    ...extra,
  });
}

/** С ccusage: сводка говорит, что сверка есть. */
const withReconcile = (reconcile: unknown, extra: Record<string, unknown> = {}) =>
  api(SUMMARY, complexityUsage(), TASKS, reconcile, extra, { ...OVERVIEW, reconcile_available: true });

type Calls = { url: string; method?: string }[];
const allUsageUrls = (calls: Calls) => calls.filter((c) => c.url.startsWith("/api/usage")).map((c) => c.url);
/** Запросы таблицы разреза `/api/usage?by=…`. */
const usageUrls = (calls: Calls) => calls.filter((c) => c.url.startsWith("/api/usage?")).map((c) => c.url);
const overviewUrls = (calls: Calls) => calls.filter((c) => c.url.startsWith("/api/usage/overview")).map((c) => c.url);
const complexityUrls = (calls: Calls) =>
  calls.filter((c) => c.url.startsWith("/api/usage/complexity")).map((c) => c.url);
const reconcileUrls = (calls: Calls) => calls.filter((c) => c.url.startsWith("/api/usage/reconcile")).map((c) => c.url);
const keys = () =>
  within(screen.getAllByRole("table")[0]!)
    .getAllByRole("row")
    .slice(1)
    .map((r) => r.querySelector("[data-task]")?.getAttribute("data-task") ?? r.querySelector("td")?.textContent);

const radios = (name: string) =>
  within(screen.getByRole("radiogroup", { name }))
    .getAllByRole("radio")
    .map((r) => r.textContent);

// --- сводка и ленивость

test("открытие без ?by= — ровно один запрос расхода: сводка без дубля полос лимитов; таблицы и списка задач нет", async () => {
  const { calls } = api();
  renderAt("/usage?project=all");
  const plan = await screen.findByRole("region", { name: "Лимиты подписок" });
  expect(await within(plan).findByRole("progressbar")).toBeTruthy();
  const summary = await screen.findByRole("region", { name: "Сводка расхода" });
  expect(within(summary).getByText("$3.50")).toBeTruthy();
  expect(within(summary).getByText("1.2 млн")).toBeTruthy();
  expect(within(summary).getByText("5")).toBeTruthy();
  expect(within(summary).getByText("неудачных: 2")).toBeTruthy();
  expect(within(summary).getByText("По дням")).toBeTruthy();
  // Полосы лимитов — только в PlanUsageSection, в UsageSummary не дублируются
  expect(within(summary).queryByRole("region", { name: "Лимит недели" })).toBeNull();
  expect(within(summary).queryByRole("progressbar")).toBeNull();
  expect(screen.getAllByRole("progressbar")).toHaveLength(1);
  expect(screen.getByText("Выберите разрез, чтобы увидеть таблицу.")).toBeTruthy();
  // дать запросам шанс уйти
  await new Promise((r) => setTimeout(r, 20));
  expect(allUsageUrls(calls)).toEqual(["/api/usage/overview"]);
  expect(calls.some((c) => c.url.startsWith("/api/tasks") || c.url.includes("/tasks"))).toBe(false);
  expect(screen.queryByRole("table")).toBeNull();
  // старой раскладки нет: блока лимита, карточек итогов и пояснений
  expect(screen.queryByRole("region", { name: "Лимит недели" })).toBeNull();
  expect(screen.queryByText("Неудачных")).toBeNull();
  expect(screen.queryByText(/без задач старой доски/)).toBeNull();
  expect(screen.queryByText(/доля недельного лимита подписки/)).toBeNull();
  // разрез не выбран
  const group = screen.getByRole("radiogroup", { name: "Разрез" });
  for (const r of within(group).getAllByRole("radio")) expect(r.getAttribute("aria-checked")).toBe("false");
});

test("проект по умолчанию — последний открытый", async () => {
  localStorage.setItem("sheberhana.project", "2");
  const { calls } = api();
  renderAt("/usage");
  await screen.findByRole("region", { name: "Сводка расхода" });
  expect(overviewUrls(calls)).toEqual(["/api/usage/overview?project=2"]);
  expect(usageUrls(calls)).toEqual([]);
});

test("ошибка сводки — сообщение и «Повторить»", async () => {
  api(SUMMARY, complexityUsage(), TASKS, { available: false }, {}, () => json({ error: "boom", message: "сломалось" }, 500));
  renderAt("/usage?project=all");
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByText("сломалось")).toBeTruthy();
  expect(screen.getByText("Не удалось загрузить расход")).toBeTruthy();
});

test("ошибка разреза — сообщение в блоке разрезов, сводка на месте", async () => {
  api(() => json({ error: "boom", message: "разрез сломался" }, 500));
  renderAt("/usage?by=model&project=all");
  expect(await screen.findByText("разрез сломался")).toBeTruthy();
  expect(screen.getByText("Не удалось загрузить разрез")).toBeTruthy();
  expect(screen.getByRole("region", { name: "Сводка расхода" })).toBeTruthy();
});

// --- вкладки разрезов

test("на виду 4 разреза; остальные — после «Ещё разрезы», выбор уходит в адрес и запрос", async () => {
  const user = userEvent.setup();
  const { calls } = api();
  const { router } = renderAt("/usage?project=all");
  await screen.findByRole("region", { name: "Сводка расхода" });
  expect(radios("Разрез")).toEqual(["Задачи", "Модели", "Движки", "Проекты"]);
  expect(screen.queryByRole("radiogroup", { name: "Ещё разрезы" })).toBeNull();
  expect(screen.queryByRole("radio", { name: "Дни" })).toBeNull();

  const more = screen.getByRole("button", { name: "Ещё разрезы" });
  expect(more.getAttribute("aria-expanded")).toBe("false");
  await user.click(more);
  expect(more.getAttribute("aria-expanded")).toBe("true");
  expect(radios("Ещё разрезы")).toEqual(["Запуски", "Фичи", "Агенты и исполнители", "Дни"]);

  await user.click(screen.getByRole("radio", { name: "Дни" }));
  await waitFor(() => expect(usageUrls(calls)).toEqual(["/api/usage?by=day"]));
  expect(router.state.location.search).toBe("?project=all&by=day");
  expect(screen.getByRole("radio", { name: "Дни" }).getAttribute("aria-checked")).toBe("true");
  await ready();

  await user.click(screen.getByRole("radio", { name: "Движки" }));
  await waitFor(() => expect(usageUrls(calls)).toContain("/api/usage?by=engine"));
  expect(router.state.location.search).toBe("?project=all&by=engine");
  expect(screen.getByRole("radio", { name: "Дни" }).getAttribute("aria-checked")).toBe("false");
  // сводка не перезапрашивается при смене разреза
  expect(overviewUrls(calls)).toEqual(["/api/usage/overview"]);
});

test("разрез из «Ещё» в адресе — раскрытие открыто и пункт выбран", async () => {
  api({ ...SUMMARY, rows: [row("41", { week_pct: 8 })] });
  renderAt("/usage?by=run&project=all");
  await ready();
  expect(screen.getByRole("button", { name: "Ещё разрезы" }).getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByRole("radio", { name: "Запуски" }).getAttribute("aria-checked")).toBe("true");
  expect(keys()).toEqual(["Запуск #41"]);
});

test("разрез — доступная группа с выбранным пунктом", async () => {
  api();
  renderAt("/usage?by=model&project=all");
  await ready();
  const group = screen.getByRole("radiogroup", { name: "Разрез" });
  expect(within(group).getByRole("radio", { name: "Модели" }).getAttribute("aria-checked")).toBe("true");
  expect(within(group).getByRole("radio", { name: "Задачи" }).getAttribute("aria-checked")).toBe("false");
});

test("вкладки разреза прокручиваются вбок на узком экране", async () => {
  api();
  renderAt("/usage?by=task&project=all");
  await ready();
  const group = screen.getByRole("radiogroup", { name: "Разрез" });
  expect(group.parentElement!.className).toContain("overflow-x-auto");
  expect(group.parentElement!.className).toContain("max-w-full");
});

// --- период и фильтры

test("смена разреза и проекта отражается в запросах и адресе", async () => {
  const user = userEvent.setup();
  const { calls } = api();
  const { router } = renderAt("/usage?by=task&project=all");
  await ready();
  expect(overviewUrls(calls)).toEqual(["/api/usage/overview"]);

  await user.click(screen.getByRole("radio", { name: "Модели" }));
  await waitFor(() => expect(usageUrls(calls)).toContain("/api/usage?by=model"));
  expect(router.state.location.search).toBe("?by=model&project=all");

  await waitFor(async () => expect(await optionLabels(user, screen.getByLabelText("Расход по проекту"))).toContain("alpha"));
  await pickOption(user, screen.getByLabelText("Расход по проекту"), "1");
  await waitFor(() => expect(usageUrls(calls)).toContain("/api/usage?by=model&project=1"));
  expect(overviewUrls(calls)).toContain("/api/usage/overview?project=1");
  expect(router.state.location.search).toBe("?by=model&project=1");

  await pickOption(user, screen.getByLabelText("Расход по проекту"), "all");
  await waitFor(() => expect(router.state.location.search).toBe("?by=model&project=all"));
  expect(usageUrls(calls).at(-1)).toBe("/api/usage?by=model");
});

test("смена проекта без разреза — меняется только сводка, адрес без by", async () => {
  const user = userEvent.setup();
  const { calls } = api();
  const { router } = renderAt("/usage?project=all");
  await screen.findByRole("region", { name: "Сводка расхода" });
  await waitFor(async () => expect(await optionLabels(user, screen.getByLabelText("Расход по проекту"))).toContain("beta"));
  await pickOption(user, screen.getByLabelText("Расход по проекту"), "2");
  await waitFor(() => expect(overviewUrls(calls)).toEqual(["/api/usage/overview", "/api/usage/overview?project=2"]));
  expect(router.state.location.search).toBe("?project=2");
  expect(usageUrls(calls)).toEqual([]);
});

test("переключатель периода: по умолчанию «Эта неделя», выбор уходит в запросы и адрес", async () => {
  const user = userEvent.setup();
  const { calls } = api();
  const { router } = renderAt("/usage?by=task&project=all");
  await ready();
  const group = screen.getByRole("radiogroup", { name: "Период" });
  expect(within(group).getByRole("radio", { name: "Эта неделя" }).getAttribute("aria-checked")).toBe("true");

  await user.click(within(group).getByRole("radio", { name: "Прошлая неделя" }));
  await waitFor(() => expect(usageUrls(calls)).toContain("/api/usage?by=task&period=prev_week"));
  expect(overviewUrls(calls)).toContain("/api/usage/overview?period=prev_week");
  expect(router.state.location.search).toBe("?by=task&project=all&period=prev_week");

  await user.click(within(group).getByRole("radio", { name: "Всё время" }));
  await waitFor(() => expect(usageUrls(calls)).toContain("/api/usage?by=task&period=all"));
  expect(overviewUrls(calls)).toContain("/api/usage/overview?period=all");

  await user.click(within(group).getByRole("radio", { name: "Эта неделя" }));
  await waitFor(() => expect(router.state.location.search).toBe("?by=task&project=all"));
});

test("выбор агента уходит в запросы и адрес", async () => {
  const user = userEvent.setup();
  const { calls } = api();
  const { router } = renderAt("/usage?by=task&project=all");
  await ready();
  expect(usageUrls(calls)).toEqual(["/api/usage?by=task"]);
  expect(screen.queryByText(/Расход агента/)).toBeNull();

  await waitFor(async () => expect(await optionLabels(user, screen.getByLabelText("Агент"))).toContain("coder"));
  await pickOption(user, screen.getByLabelText("Агент"), "4");
  await waitFor(() => expect(usageUrls(calls)).toContain("/api/usage?by=task&agent=4"));
  expect(overviewUrls(calls)).toContain("/api/usage/overview?agent=4");
  expect(router.state.location.search).toBe("?by=task&project=all&agent=4");

  await pickOption(user, screen.getByLabelText("Агент"), "all");
  await waitFor(() => expect(router.state.location.search).toBe("?by=task&project=all"));
  expect(usageUrls(calls).at(-1)).toBe("/api/usage?by=task");
});

test("ссылка с параметром agent: запросы, строка «Расход агента» и ссылка", async () => {
  const { calls } = api();
  renderAt("/usage?by=day&project=1&agent=4");
  await ready();
  expect(usageUrls(calls)).toEqual(["/api/usage?by=day&project=1&agent=4"]);
  expect(overviewUrls(calls)).toEqual(["/api/usage/overview?project=1&agent=4"]);
  expect(await screen.findByText(/Расход агента coder/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Открыть агента" }).getAttribute("href")).toBe("/agents/4");
});

// --- таблица разреза

test("со ?by=task разрез грузится сразу: строки по «% недели»", async () => {
  const { calls } = api();
  renderAt("/usage?by=task&project=all");
  await ready();
  expect(usageUrls(calls)).toEqual(["/api/usage?by=task"]);
  expect(screen.getByText("15%")).toBeTruthy();
  expect(keys()).toEqual(["SPR-1-WEB-B", "SPR-1-WEB-A"]);
});

test("старый сервис без week_pct — в ячейках «—»", async () => {
  api({
    total: { runs: 1, tokens: 10, output: 1, cost_usd: 1, seconds: 5 },
    failed: 0,
    rows: [{ key: "SPR-1-WEB-A", runs: 1, tokens: 10, output: 1, cost_usd: 1, seconds: 5 }],
  });
  renderAt("/usage?by=task&project=1");
  await ready();
  expect(within(screen.getAllByRole("table")[0]!).getAllByRole("row")[1]!.textContent).toContain("—");
});

test("оценочные строки — со знаком «≈»", async () => {
  api({
    ...SUMMARY,
    total: { ...SUMMARY.total, estimate: true },
    rows: [{ ...row("SPR-1-WEB-B", { week_pct: 4.2 }), estimate: true }, row("SPR-1-WEB-A", { week_pct: 30 })],
  });
  renderAt("/usage?by=task&project=1");
  await ready();
  expect(screen.getByText("≈4,2%")).toBeTruthy();
  expect(screen.getByText("30%")).toBeTruthy();
});

test("карточка расхода содержит подписи и значения процента, токенов и времени", async () => {
  api();
  renderAt("/usage?by=task&project=1");
  const link = await screen.findByRole("link", { name: "Шапка сайта" });
  const card = within(link.closest("tr")!);
  expect(card.getByText("% недели")).toBeTruthy();
  expect(card.getByText("15%")).toBeTruthy();
  expect(card.getByText("Токены")).toBeTruthy();
  expect(card.getByText("900 тыс.")).toBeTruthy();
  expect(card.getByText("Время")).toBeTruthy();
  expect(card.getByText("1 мин 00 с")).toBeTruthy();
});

test("«Задачи»: название ссылкой, ID и область вторым планом, полное название в title", async () => {
  api();
  renderAt("/usage?by=task&project=1");
  const link = await screen.findByRole("link", { name: "Шапка сайта" });
  expect(link.getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-B");
  const ref = link.closest("[data-slot='task-ref']")!;
  expect(ref.getAttribute("data-task")).toBe("SPR-1-WEB-B");
  expect(within(ref as HTMLElement).getByText("SPR-1-WEB-B").className).toContain("text-muted-foreground");
  expect(within(ref as HTMLElement).getByText("WEB")).toBeTruthy();
  expect(ref.querySelector("[data-slot='task-ref-title']")!.getAttribute("title")).toBe("Шапка сайта");
});

test("«Все проекты»: ссылка по проекту задачи; ID в двух проектах — без ссылки", async () => {
  api(SUMMARY, complexityUsage(), [
    task({ id: "SPR-1-WEB-B", project_id: 2, title: "Шапка сайта" }),
    task({ id: "SPR-1-WEB-A", project_id: 1, title: "Таблица расхода" }),
    task({ id: "SPR-1-WEB-A", project_id: 2, title: "Другая таблица" }),
  ]);
  renderAt("/usage?by=task&project=all");
  const link = await screen.findByRole("link", { name: "Шапка сайта" });
  expect(link.getAttribute("href")).toBe("/p/2/tasks/SPR-1-WEB-B");
  expect(screen.queryByRole("link", { name: /SPR-1-WEB-A|таблица/i })).toBeNull();
  expect(screen.getAllByText("SPR-1-WEB-A").length).toBeGreaterThan(0);
});

test("названия не загрузились — виден ID", async () => {
  api(SUMMARY, complexityUsage(), []);
  renderAt("/usage?by=task&project=1");
  const link = await screen.findByRole("link", { name: "SPR-1-WEB-B" });
  expect(link.getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-B");
});

test("запуски без задачи: подпись вместо пустой строки и без ссылки", async () => {
  api({ ...SUMMARY, rows: [row("", { cost_usd: 2 }), row("SPR-1-WEB-A")] });
  const first = renderAt("/usage?by=task&project=1");
  const label = await screen.findByText("без задачи (планирование)");
  expect(label.className).toContain("text-muted-foreground");
  expect(label.closest("a")).toBeNull();
  expect((await screen.findByRole("link", { name: "Таблица расхода" })).getAttribute("href")).toBe(
    "/p/1/tasks/SPR-1-WEB-A",
  );
  first.unmount();

  renderAt("/usage?by=task&project=all");
  expect(await screen.findByText("без задачи (планирование)")).toBeTruthy();
  expect(screen.queryByRole("link", { name: /без задачи/ })).toBeNull();
});

test("нет ссылок на задачи и списка задач в других разрезах", async () => {
  const { calls } = api();
  renderAt("/usage?by=agent&project=1");
  await ready();
  expect(screen.queryByRole("link", { name: "SPR-1-WEB-B" })).toBeNull();
  expect(calls.some((c) => c.url.includes("/tasks"))).toBe(false);
});

test("сортировка по столбцу", async () => {
  const user = userEvent.setup();
  api();
  renderAt("/usage?by=task&project=all");
  await ready();

  await user.click(screen.getByRole("button", { name: "Задача" }));
  expect(keys()).toEqual(["SPR-1-WEB-A", "SPR-1-WEB-B"]);
  await user.click(screen.getByRole("button", { name: /^Задача/ }));
  expect(keys()).toEqual(["SPR-1-WEB-B", "SPR-1-WEB-A"]);

  await user.click(screen.getByRole("button", { name: "Запусков" }));
  expect(keys()).toEqual(["SPR-1-WEB-B", "SPR-1-WEB-A"]);
  const main = within(screen.getAllByRole("table")[0]!);
  expect(main.getByRole("columnheader", { name: /Запусков/ }).getAttribute("aria-sort")).toBe("descending");
  await user.click(screen.getByRole("button", { name: /^Запусков/ }));
  expect(main.getByRole("columnheader", { name: /Запусков/ }).getAttribute("aria-sort")).toBe("ascending");
  expect(keys()).toEqual(["SPR-1-WEB-A", "SPR-1-WEB-B"]);
});

test("по умолчанию строки отсортированы по «% недели», больше сверху; строки без процента — в конце", async () => {
  api({
    ...SUMMARY,
    rows: [row("SPR-1-WEB-A", { week_pct: 1 }), { ...row("SPR-1-WEB-C"), week_pct: null }, row("SPR-1-WEB-B", { week_pct: 9 })],
  });
  renderAt("/usage?by=task&project=1");
  await ready();
  expect(keys()).toEqual(["SPR-1-WEB-B", "SPR-1-WEB-A", "SPR-1-WEB-C"]);
  const main = within(screen.getAllByRole("table")[0]!);
  expect(main.getByRole("columnheader", { name: /% недели/ }).getAttribute("aria-sort")).toBe("descending");
});

test("«Фичи»: корневая задача — название со ссылкой, запрос by=feature", async () => {
  const { calls } = api({ ...SUMMARY, rows: [row("SPR-1-WEB-B", { week_pct: 18 })] });
  renderAt("/usage?by=feature&project=1");
  const link = await screen.findByRole("link", { name: "Шапка сайта" });
  expect(link.getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-B");
  expect(usageUrls(calls)).toEqual(["/api/usage?by=feature&project=1"]);
  expect(screen.getByRole("button", { name: "Фича" })).toBeTruthy();
});

test("«Проекты» — названия проектов вместо ID", async () => {
  api({ ...SUMMARY, rows: [row("2", { week_pct: 8 }), row("1", { week_pct: 12 })] });
  renderAt("/usage?by=project&project=all");
  await ready();
  await waitFor(() => expect(keys()).toEqual(["alpha", "beta"]));
});

test("«Дни» — новые сверху", async () => {
  api({
    ...SUMMARY,
    rows: [row("2026-11-23", { cost_usd: 3 }), row("2026-11-25", { cost_usd: 1 }), row("2026-11-24", { cost_usd: 2 })],
  });
  renderAt("/usage?by=day&project=all");
  await ready();
  expect(keys()).toEqual(["2026-11-25", "2026-11-24", "2026-11-23"]);
});

test("пустой разрез", async () => {
  api({ total: { runs: 0, tokens: 0, output: 0, cost_usd: 0, week_pct: 0, seconds: 0 }, failed: 0, rows: [] });
  renderAt("/usage?by=task&project=all");
  expect(await screen.findByText("расхода пока нет")).toBeTruthy();
});

test("«Агенты и исполнители»: ссылки только у созданных агентов", async () => {
  api({ ...SUMMARY, rows: [row("coder"), row("dev-2")] });
  renderAt("/usage?by=agent&project=all");
  await ready();
  expect(screen.getByRole("radio", { name: "Агенты и исполнители" })).toBeTruthy();
  await waitFor(() => expect(screen.getByRole("link", { name: "coder" }).getAttribute("href")).toBe("/agents/4"));
  expect(screen.queryByRole("link", { name: "dev-2" })).toBeNull();
  expect(screen.getByText("dev-2")).toBeTruthy();
});

test("в таблице с 60 строками контейнер не сжимается и строки видны", async () => {
  const many = Array.from({ length: 60 }, (_, i) => row(`SPR-${i + 1}-WEB-X`, { cost_usd: 0.5 }));
  api({ ...SUMMARY, rows: many });
  renderAt("/usage?by=task&project=all");
  await ready();
  const container = screen.getAllByRole("table")[0]!.parentElement!;
  const classes = container.className.split(/\s+/);
  expect(classes).toContain("shrink-0");
  expect(classes).not.toContain("shrink");
  expect(classes).toContain("max-h-[70vh]");
  expect(keys()).toHaveLength(60);
});

test("вкладка «Модели»: первый столбец называется «Модель»", async () => {
  api({ ...SUMMARY, rows: [row("claude-opus-5-5")] });
  renderAt("/usage?by=model&project=all");
  await ready();
  expect(screen.getByRole("button", { name: "Модель" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Задача" })).toBeNull();
});

test("первый столбец по разрезу: Задача, Агент, Движок, День", async () => {
  api();
  for (const [by, label] of [
    ["task", "Задача"],
    ["agent", "Агент"],
    ["engine", "Движок"],
    ["day", "День"],
  ] as const) {
    const r = renderAt(`/usage?by=${by}&project=all`);
    await ready();
    expect(screen.getByRole("button", { name: label })).toBeTruthy();
    r.unmount();
  }
});

// --- «По сложности»

const level = (over: Record<string, unknown>) => ({
  ...complexityUsage().rows[0]!,
  ...over,
});

const openComplexity = async (user: ReturnType<typeof userEvent.setup>) => {
  const toggle = await screen.findByRole("button", { name: "По сложности" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await user.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  return screen.findByRole("table", { name: "По сложности" });
};

test("«По сложности» свёрнута: запроса нет, после раскрытия — таблица из ответа, доля null — «—»", async () => {
  const user = userEvent.setup();
  const { calls } = api(
    SUMMARY,
    complexityUsage({
      rows: [
        level({ level: "easy", tasks: 7, closed_tasks: 6, first_try_share: 0.83, escalated_tasks: 0, runs: 9, cost_usd: 0.25 }),
        level({ level: "hard", tasks: 2, closed_tasks: 0, first_try_share: null, escalated_tasks: 2, runs: 5, cost_usd: 8 }),
      ],
    }),
  );
  renderAt("/usage?project=all");
  await screen.findByRole("region", { name: "Сводка расхода" });
  await new Promise((r) => setTimeout(r, 20));
  expect(complexityUrls(calls)).toEqual([]);
  expect(screen.queryByRole("table", { name: "По сложности" })).toBeNull();
  expect(screen.getByText("по всем исполнителям")).toBeTruthy();

  const table = await openComplexity(user);
  expect(complexityUrls(calls)).toEqual(["/api/usage/complexity"]);
  const rows = within(table).getAllByRole("row");
  expect(rows).toHaveLength(3);
  const easy = within(rows[1]!).getAllByRole("cell").map((c) => c.textContent);
  expect(easy).toEqual(["лёгкая", "7", "6", "83%", "0", "9", "12 тыс."]);
  const hard = within(rows[2]!).getAllByRole("cell").map((c) => c.textContent);
  expect(hard[0]).toBe("сложная");
  expect(hard[3]).toBe("—");

  // свернуть — таблица скрыта
  await user.click(screen.getByRole("button", { name: "По сложности" }));
  expect(screen.queryByRole("table", { name: "По сложности" })).toBeNull();
});

test("«По сложности»: сравнение «всё на сильной» в долларах не показывается", async () => {
  const user = userEvent.setup();
  api(
    SUMMARY,
    complexityUsage({
      strong: { engine: "claude", model: "claude-opus-5-5", actual_cost_usd: 1.5, cost_usd: 4.5, note: "по тарифам API" },
    }),
  );
  renderAt("/usage?project=all");
  const table = await openComplexity(user);
  expect(screen.queryByText(/было бы/)).toBeNull();
  expect(table.closest("section")!.textContent).not.toContain("$");
});

test("«По сложности»: смена проекта меняет запрос, агент — нет", async () => {
  const user = userEvent.setup();
  const { calls } = api();
  renderAt("/usage?by=task&project=all");
  await openComplexity(user);
  expect(complexityUrls(calls)).toEqual(["/api/usage/complexity"]);

  await waitFor(async () => expect(await optionLabels(user, screen.getByLabelText("Расход по проекту"))).toContain("alpha"));
  await pickOption(user, screen.getByLabelText("Расход по проекту"), "1");
  await waitFor(() => expect(complexityUrls(calls)).toContain("/api/usage/complexity?project=1"));

  await waitFor(async () => expect(await optionLabels(user, screen.getByLabelText("Агент"))).toContain("coder"));
  await pickOption(user, screen.getByLabelText("Агент"), "4");
  await waitFor(() => expect(usageUrls(calls)).toContain("/api/usage?by=task&project=1&agent=4"));
  expect(complexityUrls(calls)).toEqual(["/api/usage/complexity", "/api/usage/complexity?project=1"]);
});

// --- «Сверка с ccusage»

test("без ccusage (reconcile_available: false) — блока сверки нет и запроса нет", async () => {
  const { calls } = api();
  renderAt("/usage?project=all");
  await screen.findByRole("region", { name: "Сводка расхода" });
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.queryByRole("region", { name: "Сверка с ccusage" })).toBeNull();
  expect(screen.queryByText("ccusage не установлен")).toBeNull();
  expect(reconcileUrls(calls)).toEqual([]);
});

test("«Сверка с ccusage»: таблица по дням и движкам, расхождение > 10% выделено", async () => {
  const { calls } = withReconcile({
    available: true,
    rows: [
      { day: "2026-11-29", engine: "claude", ours_usd: 1.15, ccusage_usd: 1.0, diff_pct: 15.2, checked: "2026-11-29 12:00:00" },
      { day: "2026-11-28", engine: "claude", ours_usd: 0.7, ccusage_usd: 0.8, diff_pct: -12.5, checked: "2026-11-29 12:00:00" },
      { day: "2026-11-27", engine: "claude", ours_usd: 1.1, ccusage_usd: 1.0, diff_pct: 10, checked: "2026-11-29 12:00:00" },
      { day: "2026-11-26", engine: "codex", ours_usd: 0.5, ccusage_usd: 0.5, diff_pct: 0, checked: "2026-11-29 12:00:00" },
      { day: "2026-11-25", engine: "claude", ours_usd: 0.4, ccusage_usd: 0, diff_pct: null, checked: "2026-11-29 12:00:00" },
    ],
  });
  renderAt("/usage?project=all");
  const table = await screen.findByRole("table", { name: "Сверка с ccusage" });
  expect(reconcileUrls(calls)).toEqual(["/api/usage/reconcile"]);
  const rows = within(table).getAllByRole("row");
  expect(rows).toHaveLength(6);

  const cells = (i: number) => within(rows[i]!).getAllByRole("cell").map((c) => c.textContent);
  expect(cells(1)).toEqual(["2026-11-29", "claude", "$1.15", "$1.00", "+15,2%"]);
  expect(rows[1]!.hasAttribute("data-divergent")).toBe(true);

  expect(cells(2)).toEqual(["2026-11-28", "claude", "$0.70", "$0.80", "−12,5%"]);
  expect(rows[2]!.hasAttribute("data-divergent")).toBe(true);

  // ровно 10%, 0% и null не выделяются
  expect(cells(3)).toEqual(["2026-11-27", "claude", "$1.10", "$1.00", "+10%"]);
  expect(rows[3]!.hasAttribute("data-divergent")).toBe(false);

  expect(cells(4)).toEqual(["2026-11-26", "codex", "$0.50", "$0.50", "0%"]);
  expect(rows[4]!.hasAttribute("data-divergent")).toBe(false);

  expect(cells(5)).toEqual(["2026-11-25", "claude", "$0.40", "$0.00", "—"]);
  expect(rows[5]!.hasAttribute("data-divergent")).toBe(false);
});

const DRIFT_ROW = {
  day: "2026-11-30",
  engine: "claude",
  ours_usd: 12.4,
  ccusage_usd: 15.1,
  diff_pct: -17.9,
  checked: "2026-12-01 09:00:00",
};

/** Плашка расхождения: role="status" (у загрузки тоже status, поэтому ищем по тексту). */
const driftBanner = async (section: HTMLElement) =>
  (await within(section).findByText(/расходится с ccusage/)).closest<HTMLElement>("[role='status']")!;

test("«Сверка с ccusage»: плашка расхождения цены дня над таблицей", async () => {
  withReconcile({ available: true, rows: [DRIFT_ROW], drift: DRIFT_ROW });
  renderAt("/usage?project=all");
  const section = await screen.findByRole("region", { name: "Сверка с ccusage" });
  const banner = await driftBanner(section);
  expect(banner.getAttribute("data-slot")).toBe("cost-drift");
  expect(banner.textContent).toContain("Цена 30.11.2026 расходится с ccusage: у нас $12.40, ccusage $15.10 (−17,9%)");
  expect(banner.textContent).toContain("claude");
  expect(banner.textContent).toContain("проверено");
  const table = within(section).getByRole("table", { name: "Сверка с ccusage" });
  // плашка стоит перед таблицей
  expect(banner.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("«Сверка с ccusage»: drift: null или без поля — плашки нет", async () => {
  for (const extra of [{ drift: null }, {}]) {
    withReconcile({ available: true, rows: [DRIFT_ROW], ...extra });
    const view = renderAt("/usage?project=all");
    const section = await screen.findByRole("region", { name: "Сверка с ccusage" });
    await within(section).findByRole("table", { name: "Сверка с ccusage" });
    expect(section.querySelector("[data-slot='cost-drift']")).toBeNull();
    expect(within(section).queryByText(/расходится с ccusage/)).toBeNull();
    view.unmount();
  }
});

test("«Сверка с ccusage»: diff_pct: null — в плашке «у ccusage $0»", async () => {
  const drift = { ...DRIFT_ROW, ccusage_usd: 0, ours_usd: 2, diff_pct: null };
  withReconcile({ available: true, rows: [drift], drift });
  renderAt("/usage?project=all");
  const section = await screen.findByRole("region", { name: "Сверка с ccusage" });
  const banner = await driftBanner(section);
  expect(banner.textContent).toContain("у нас $2.00, ccusage $0.00 (у ccusage $0)");
});

test("«Сверка с ccusage»: пустое состояние, запуск сверки по кнопке и ошибка", async () => {
  const user = userEvent.setup();
  const { calls } = withReconcile(
    { available: true, rows: [] },
    {
      "POST /api/usage/reconcile": {
        available: true,
        rows: [
          { day: "2026-11-29", engine: "claude", ours_usd: 2.0, ccusage_usd: 1.5, diff_pct: 33.3, checked: "2026-11-29 14:00:00" },
        ],
      },
    },
  );
  const first = renderAt("/usage?project=all");
  const section = await screen.findByRole("region", { name: "Сверка с ccusage" });
  expect(await within(section).findByText("сверки пока нет")).toBeTruthy();

  await user.click(within(section).getByRole("button", { name: "Сверить сейчас" }));
  const table = await within(section).findByRole("table", { name: "Сверка с ccusage" });
  expect(within(table).getByText("+33,3%")).toBeTruthy();
  expect(calls.some((c) => c.method === "POST" && c.url === "/api/usage/reconcile")).toBe(true);
  first.unmount();

  // ошибка загрузки сверки
  withReconcile(() => json({ error: "boom", message: "сверка сломалась" }, 500));
  renderAt("/usage?project=all");
  const errSection = await screen.findByRole("region", { name: "Сверка с ccusage" });
  expect(await within(errSection).findByRole("alert")).toBeTruthy();
  expect(within(errSection).getByText("сверка сломалась")).toBeTruthy();
});
