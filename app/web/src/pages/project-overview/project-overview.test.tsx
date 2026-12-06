import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, configure, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Home, ProjectSummary } from "@sheberhana/shared";
import { json, mockApi, type ApiCall } from "../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../test/legacy-pages.tsx";
import {
  agent,
  attentionItem,
  dashboard,
  dashboardAgent,
  dashboardProject,
  feedItem,
  feedPage,
  inspection,
  project,
} from "../../test/fixtures.ts";
import { passport } from "../passport/fixtures.ts";
import { roomMetrics, roomMetricsNoCost, roomTopic } from "../chat/report/fixtures.ts";

configure({ asyncUtilTimeout: 5000 });

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const counts = (o: Partial<Home["today"]> = {}) => ({ created: 0, taken: 0, merged: 0, held: 0, returned: 0, ...o });

function home(over: Partial<Home> = {}): Home {
  const days = Array.from({ length: 14 }, (_, i) => ({
    date: `2026-11-${String(13 + i).padStart(2, "0")}`,
    merged: 0,
    returned: 0,
    avg_minutes: 0,
    cost_usd: 0,
  }));
  return {
    date: "2026-11-26",
    project_id: 1,
    today: counts(),
    yesterday: counts(),
    days,
    live: [],
    top_agents: [],
    usage_today: { cost_usd: 0, tokens: 0 },
    usage_14d: { cost_usd: 0, tokens: 0 },
    ...over,
  };
}

const EMPTY_SUMMARY: ProjectSummary = {
  waiting: { count: 0, top3: [] },
  live: [],
  stuck: { count: 0, top3: [] },
  plan: null,
  merged_7d: 0,
  cost_today: 0,
  cost_7d: 0,
  estimates_alert: null,
};

/** Как sheberhana: идёт работа, есть что решить, план наполовину, расход. */
const BUSY_SUMMARY: ProjectSummary = {
  waiting: {
    count: 4,
    top3: [
      attentionItem({ kind: "question", task_id: "SPR-1-WEB-ADD_A", title: "Вопрос по A" }),
      attentionItem({ kind: "plan_ready", task_id: null, title: "План вкладок", plan_id: 5 }),
      attentionItem({ kind: "hold", task_id: "SPR-1-WEB-ADD_C", title: "Пауза C" }),
    ],
  },
  live: [dashboardAgent({ name: "auto-1" }), dashboardAgent({ name: "auto-2", task_id: "SPR-1-WEB-ADD_Y" })],
  stuck: {
    count: 2,
    top3: [
      { task_id: "SPR-1-SERVER-FIX_S", title: "Застрявшая", status: "hold", updated: "2026-11-20 10:00" },
      { task_id: "SPR-1-SERVER-FIX_T", title: "Долгая", status: "work", updated: "2026-11-21 10:00" },
    ],
  },
  plan: { title: "Вкладки проекта", done: 3, total: 7 },
  merged_7d: 12,
  cost_today: 1.5,
  cost_7d: 23.456,
  estimates_alert: { share_within_30: 0.4, threshold: 0.5 },
};

const ZERO_COUNTS = { draft: 0, new: 0, work: 0, review: 0, hold: 0, done: 0, old: 0 };

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "sheberhana" })],
    "GET /api/projects/1": project({ id: 1, name: "sheberhana", description: "Трекер задач для агентов\nВторая строка" }),
    "GET /api/projects/1/summary": BUSY_SUMMARY,
    "GET /api/dashboard": dashboard({
      projects: [dashboardProject({ id: 1, name: "sheberhana", counts: { ...ZERO_COUNTS, new: 2, work: 2, hold: 1, done: 30 } })],
    }),
    "GET /api/dashboard/home": home(),
    "GET /api/agents": [agent({ name: "dev-1" })],
    "GET /api/dashboard/feed": feedPage({ items: [feedItem({ id: "e:1", kind: "merged", task_title: "Первая" })] }),
    "GET /api/projects/1/estimates": { count: 0, overall: null, by_area: [], by_complexity: [], by_area_complexity: [], worst: [] },
    "GET /api/projects/1/passport": passport({ description: "Трекер задач для агентов" }),
    // чат без тем — блока «Чат за неделю» нет
    "GET /api/projects/1/room/topics": [],
    "GET /api/projects/1/autopilot": { enabled: false, plan_max: 8, hourly_max: 20, disabled_reason: "" },
    // дерево проектов в меню грузит чаты открытого проекта
    "GET /api/projects/1/chats": [],
    ...over,
  });
}

/** Пустой проект, как qural сразу после подключения. */
const EMPTY = {
  "GET /api/projects": [project({ id: 1, name: "qural" })],
  "GET /api/projects/1": project({ id: 1, name: "qural" }),
  "GET /api/projects/1/summary": EMPTY_SUMMARY,
  "GET /api/dashboard": dashboard({
    projects: [dashboardProject({ id: 1, name: "qural", state: "idle", agents: [], counts: ZERO_COUNTS })],
  }),
  "GET /api/projects/1/passport": passport({ name: "qural" }),
};

const block = (id: string) => document.querySelector(`[data-block=${id}]`) as HTMLElement;
/** Дождаться блока: `waitFor` повторяет, пока блок не появится. */
const blockLater = (id: string) =>
  waitFor(() => {
    const el = block(id);
    expect(el).not.toBeNull();
    return el;
  });
const slot = (name: string) => document.querySelector(`[data-slot=${name}]`)?.textContent;
const feedUrls = (calls: ApiCall[]) => calls.filter((c) => c.url.startsWith("/api/dashboard/feed")).map((c) => c.url);

test("автоматизации доступны вкладкой проекта и по прямому адресу", async () => {
  api({ "GET /api/projects/1/automations": [] });
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/overview");
  await user.click(screen.getByRole("tab", { name: "Автоматизации" }));
  expect(router.state.location.search).toBe("?tab=automations");
  const autopilotHeading = await screen.findByRole("heading", { level: 2, name: "Автопилот" });
  const rulesHeading = await screen.findByRole("heading", { level: 2, name: "Правила «когда → то»" });
  expect(autopilotHeading.compareDocumentPosition(rulesHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(await screen.findByText("Автоматизаций пока нет")).toBeTruthy();
  cleanup();
  renderAt("/p/1/overview?tab=automations");
  expect(await screen.findByRole("switch", { name: "Автопилот" })).toBeTruthy();
  expect(await screen.findByText("Автоматизаций пока нет")).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Автоматизации" }).getAttribute("aria-selected")).toBe("true");
});

test("сводка заполненного проекта (sheberhana): четыре ответа и строка об оценках", async () => {
  const { calls } = api();
  renderAt("/p/1/overview");

  await waitFor(() => expect(slot("summary-waiting")).toBe("4"));
  expect(block("waiting").textContent).toContain("4пункта ждут решения");
  const waiting = within(block("waiting")).getAllByRole("listitem");
  expect(waiting).toHaveLength(3);
  expect(waiting[0]!.textContent).toContain("вопрос");
  expect(within(waiting[0]!).getByRole("link").getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-ADD_A");
  // пункт без задачи ведёт на «Ждёт меня»
  expect(within(waiting[1]!).getByRole("link", { name: "План вкладок" }).getAttribute("href")).toBe("/");

  expect(slot("work-state")).toBe("работают 2");
  expect(block("work").querySelector("[data-slot=stuck]")?.textContent).toContain("Застряли дольше суток: 2");
  expect(within(block("work")).getByRole("link", { name: "Застрявшая" }).getAttribute("href")).toBe("/p/1/tasks/SPR-1-SERVER-FIX_S");

  expect(block("plan").textContent).toContain("Вкладки проекта");
  expect(slot("plan-progress")).toBe("готово 3 из 7");
  expect(within(block("plan")).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("3");

  expect(slot("cost-today")).toBe("$1.50");
  expect(slot("cost-7d")).toBe("$23.46");
  expect(slot("merged-7d")).toBe("12");

  const alert = document.querySelector("[data-slot=estimates-alert]") as HTMLElement;
  expect(alert.textContent).toContain("в пределах ±30% только 40% задач (порог 50%)");
  expect(within(alert).getByRole("link", { name: "Подробнее" }).getAttribute("href")).toBe("/p/1/overview?tab=agents");

  // призыва пустого проекта нет; данные — из сводки
  expect(screen.queryByText("В проекте пока пусто")).toBeNull();
  expect(calls.some((c) => c.url === "/api/projects/1/summary")).toBe(true);
});

test("сводка пустого проекта (qural): один призыв вместо пустых блоков", async () => {
  api(EMPTY);
  renderAt("/p/1/overview");
  expect(await screen.findByText("В проекте пока пусто")).toBeTruthy();
  const main = screen.getByRole("main");
  expect(within(main).getByRole("link", { name: "Поставить цель" }).getAttribute("href")).toBe("/projects/1/edit");
  expect(within(main).getByRole("link", { name: "Создать задачу" }).getAttribute("href")).toBe("/p/1/tasks/new");
  for (const id of ["waiting", "work", "plan", "cost"]) expect(block(id)).toBeNull();
  expect(document.querySelector("[data-slot=estimates-alert]")).toBeNull();
  // описания нет — в шапке ссылка «Добавить описание»
  const header = document.querySelector("[data-slot=page-header]") as HTMLElement;
  expect(within(header).getByRole("link", { name: "Добавить описание" }).getAttribute("href")).toBe("/projects/1/edit");
});

test("сводка проекта с задачами, но без работы и цели: блоки со спокойными подсказками", async () => {
  api({
    "GET /api/projects/1/summary": EMPTY_SUMMARY,
    "GET /api/dashboard": dashboard({ projects: [dashboardProject({ id: 1, counts: { ...ZERO_COUNTS, new: 3 } })] }),
  });
  renderAt("/p/1/overview");
  expect(await within(await blockLater("waiting")).findByText(/Ничего не ждёт/)).toBeTruthy();
  expect(slot("work-state")).toContain("стоит");
  expect(block("work").textContent).toContain("Застрявших задач нет");
  expect(within(block("plan")).getByRole("link", { name: "Поставить цель" }).getAttribute("href")).toBe("/projects/1/edit");
  expect(slot("cost-7d")).toBe("$0.00");
  expect(screen.queryByText("В проекте пока пусто")).toBeNull();
});

test("сводка: цель проекта без задач — подсказка обсудить план", async () => {
  api({ "GET /api/projects/1/summary": { ...EMPTY_SUMMARY, plan: { title: "Запустить продажи", done: 0, total: 0 } } });
  renderAt("/p/1/overview");
  await waitFor(() => expect(block("plan").textContent).toContain("Запустить продажи"));
  expect(block("plan").textContent).toContain("Задач по цели пока нет");
  expect(within(block("plan")).queryByRole("progressbar")).toBeNull();
});

test("сводка: ошибка загрузки — сообщение с повтором", async () => {
  api({ "GET /api/projects/1/summary": () => json({ error: "internal", message: "сбой сводки" }, 500) });
  renderAt("/p/1/overview");
  expect(await screen.findByRole("button", { name: /Повторить/ })).toBeTruthy();
});

test("«О проекте»: заголовок, описание одной строкой в шапке; в меню — пункт в дереве проекта и в ⌘K", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/p/1/overview");
  const h1 = await screen.findByRole("heading", { level: 1, name: "О проекте" });
  await waitFor(() => expect(document.title).toBe("О проекте — sheberhana — SHEBERHANA"));
  const header = h1.closest("header") as HTMLElement;
  await waitFor(() => expect(header.querySelector("[data-slot=project-description]")?.textContent).toBe("Трекер задач для агентов"));

  const nav = await screen.findByRole("navigation", { name: "Разделы" });
  expect(await within(nav).findByRole("link", { name: "sheberhana" })).toBeTruthy();
  const item = await within(nav).findByRole("link", { name: "О проекте" });
  expect(item.getAttribute("aria-current")).toBe("page");
  for (const name of ["Проект", "Обзор", "История"]) expect(within(nav).queryByRole("link", { name })).toBeNull();
  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("dialog");
  expect(await screen.findByRole("option", { name: "О проекте" })).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  const tabs = screen.getAllByRole("tab").map((t) => t.textContent);
  expect(tabs).toEqual(["Сводка", "Дорожная карта", "Дерево", "История", "Исполнители", "Автоматизации", "Правила"]);
  expect(screen.getByRole("tab", { name: "Сводка" }).getAttribute("aria-selected")).toBe("true");
});

test("вкладка «История»: по умолчанию без служебных событий, переключатель их показывает; адрес ?tab=history", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/overview");
  await user.click(await screen.findByRole("tab", { name: "История" }));
  expect(router.state.location.search).toBe("?tab=history");
  await waitFor(() => expect(document.querySelectorAll("li[data-kind]")).toHaveLength(1));
  expect(feedUrls(calls).at(-1)).toContain("project=1");
  expect(feedUrls(calls).at(-1)).toContain("important=1");

  await user.click(screen.getByRole("switch", { name: "Служебные события" }));
  await waitFor(() => expect(feedUrls(calls).at(-1)).not.toContain("important=1"));

  // выбранный вид событий важнее: «Заметки» уходят без important
  await user.click(screen.getByRole("radio", { name: "Заметки" }));
  await waitFor(() => expect(feedUrls(calls).at(-1)).toContain("kind=note"));
  expect(feedUrls(calls).at(-1)).not.toContain("important=1");
  expect(screen.queryByRole("switch", { name: "Служебные события" })).toBeNull();
});

test("вкладка «История»: «День» и выбор даты ведут в «Сегодня» с фильтром проекта", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/overview?tab=history");
  const main = await screen.findByRole("main");
  const day = await within(main).findByRole("link", { name: "День" });
  expect(day.getAttribute("href")).toBe("/today?project=1");
  await user.type(within(main).getByLabelText("Дата дня"), "2026-11-24");
  await waitFor(() => expect(router.state.location.pathname).toBe("/today/2026-11-24"));
  expect(router.state.location.search).toBe("?project=1");
});

test("вкладка «История»: пустая лента и «Сбросить фильтр»", async () => {
  api({ "GET /api/dashboard/feed": feedPage({ items: [] }) });
  const user = userEvent.setup();
  renderAt("/p/1/overview?tab=history");
  expect(await screen.findByText("Событий нет")).toBeTruthy();
  await user.click(screen.getByRole("radio", { name: "Паузы" }));
  await user.click(await screen.findByRole("button", { name: "Сбросить фильтр" }));
  expect(await screen.findByText("Событий нет")).toBeTruthy();
  expect(screen.getByRole("radio", { name: "Все" }).getAttribute("aria-checked")).toBe("true");
});

const group = (over: Record<string, unknown> = {}) => ({
  count: 6,
  median_ratio: 1.45,
  within_30: 0.5,
  median_estimate_min: 5,
  median_actual_min: 7.5,
  ...over,
});
const ESTIMATES = "GET /api/projects/1/estimates";
const EMPTY_REPORT = { count: 0, overall: null, by_area: [], by_complexity: [], by_area_complexity: [], worst: [] };

test("вкладка «Исполнители»: кто работает, ссылка на управление и таблица точности оценок", async () => {
  api({
    "GET /api/dashboard/home": home({
      live: [
        { runner: "dev-1", label: "worker · sonnet", agent_id: 3, role: "worker", project_id: 1, project_name: "sheberhana", task_id: "SPR-1-WEB-ADD_X", task_title: "X", since: "2026-11-26 10:00:00" },
      ],
    }),
    [ESTIMATES]: {
      count: 6,
      overall: group(),
      by_area: [{ ...group({ count: 4 }), area: "WEB" }],
      by_complexity: [{ ...group(), complexity: "normal" }],
      by_area_complexity: [
        { ...group({ count: 4, median_ratio: 1.75, within_30: 0.25 }), area: "WEB", complexity: "normal" },
        { ...group({ count: 2, median_ratio: 0.8, within_30: 1, median_estimate_min: 10, median_actual_min: 8 }), area: "SERVER", complexity: "hard" },
      ],
      worst: [
        { task_id: "SPR-1-WEB-ADD_X", area: "WEB", complexity: "normal", estimate_min: 4, actual_min: 12, ratio: 3 },
        { task_id: "SPR-1-SERVER-ADD_Y", area: "SERVER", complexity: "hard", estimate_min: 20, actual_min: 8, ratio: 0.4 },
      ],
    },
  });
  renderAt("/p/1/overview?tab=agents");
  expect(screen.getByRole("tab", { name: "Исполнители" }).getAttribute("aria-selected")).toBe("true");
  await waitFor(() => expect(within(block("live")).getByText("worker · sonnet")).toBeTruthy());
  expect(within(block("live")).getByRole("link", { name: "Запустить и остановить" }).getAttribute("href")).toBe("/p/1/agents");

  const b = await waitFor(() => {
    const el = block("estimates");
    expect(el.querySelector("[data-slot=estimates-median]")).not.toBeNull();
    return el;
  });
  expect(b.querySelector("[data-slot=estimates-median]")?.textContent).toBe("Факт к оценке, медиана: ×1,5");
  expect(b.querySelector("[data-slot=estimates-within]")?.textContent).toBe("В пределах ±30%: 50%");
  expect(b.textContent).toContain("lead занижает");
  const web = b.querySelector('[data-row="WEB/normal"]')!;
  expect([...web.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["WEB", "обычная", "4", "5 мин", "7,5 мин", "×1,8", "25%"]);
  const worst = within(b.querySelector("[data-slot=estimates-worst]") as HTMLElement).getAllByRole("listitem");
  expect(worst).toHaveLength(2);
  expect(worst[0]!.textContent).toContain("оценка 4 мин · факт 12 мин · ×3");
});

test("вкладка «Исполнители»: пусто — «Никто не работает» и «оценок мало»; ошибка оценок — повтор", async () => {
  api({ [ESTIMATES]: { ...EMPTY_REPORT, count: 3, overall: group({ count: 3 }) } });
  renderAt("/p/1/overview?tab=agents");
  expect(await within(await blockLater("live")).findByText("Никто не работает")).toBeTruthy();
  await waitFor(() => expect(block("estimates").textContent).toContain("Оценок пока мало (нужно 5 готовых задач с оценкой) — сейчас 3"));
  expect(block("estimates").querySelector("table")).toBeNull();
  cleanup();

  api({ [ESTIMATES]: () => json({ error: "internal", message: "сбой оценок" }, 500) });
  renderAt("/p/1/overview?tab=agents");
  expect(await within(await blockLater("estimates")).findByRole("button", { name: /Повторить/ })).toBeTruthy();
});

test("старый адрес /p/:pid/history открывает вкладку «История»", async () => {
  api();
  const { router } = renderAt("/p/1/history");
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/overview"));
  expect(router.state.location.search).toBe("?tab=history");
  expect((await screen.findByRole("tab", { name: "История" })).getAttribute("aria-selected")).toBe("true");
});

const DRAFT = "---\ndone:\n  - Тесты проходят\n---\nПравила проекта";
const NO_WORKFLOW = { path: ".sheberhana/WORKFLOW.md", branch: "main", exists: false, workflow: null, errors: [] };
const WORKFLOW_FULL = {
  path: ".sheberhana/WORKFLOW.md",
  branch: "main",
  exists: true,
  workflow: {
    done: ["Тесты проходят", "Заметка написана"],
    protected: ["app/server/migrations/", "package-lock.json"],
    hooks: { before_run: "npm ci", after_done: "" },
    text: "# Как мы работаем\n\nКоммиты **маленькие**.",
  },
  errors: [],
};
const items = (el: HTMLElement) =>
  within(el)
    .getAllByRole("listitem")
    .map((li) => li.textContent);

test("вкладка «Правила»: полный файл — готовность, защищённые пути, хуки и текст; адрес ?tab=rules", async () => {
  api({ "GET /api/projects/1/workflow": WORKFLOW_FULL });
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/overview");
  await user.click(screen.getByRole("tab", { name: "Правила" }));
  expect(router.state.location.search).toBe("?tab=rules");

  expect(items(await blockLater("workflow-done"))).toEqual(["Тесты проходят", "Заметка написана"]);
  expect(items(block("workflow-protected"))).toEqual(["app/server/migrations/", "package-lock.json"]);
  const hooks = within(block("workflow-hooks"));
  expect(hooks.getByText("npm ci")).toBeTruthy();
  expect(hooks.getByText("Не задан")).toBeTruthy();
  const text = within(block("workflow-text"));
  expect(text.getByRole("heading", { name: "Как мы работаем" })).toBeTruthy();
  expect(text.getByText("маленькие").tagName).toBe("STRONG");
  expect(screen.getByText(".sheberhana/WORKFLOW.md")).toBeTruthy();
  expect(screen.queryByText("Файл правил разобран с ошибками")).toBeNull();
  expect(screen.queryByRole("button", { name: "Предложить черновик" })).toBeNull();
});

test("вкладка «Правила»: файл с ошибкой — предупреждение сверху, разобранная часть показана", async () => {
  api({
    "GET /api/projects/1/workflow": {
      ...WORKFLOW_FULL,
      workflow: { ...WORKFLOW_FULL.workflow, done: [], protected: [], text: "" },
      errors: ["строка 3: done должен быть списком", "неизвестный ключ «hook»"],
    },
  });
  renderAt("/p/1/overview?tab=rules");
  const alert = (await screen.findByText("Файл правил разобран с ошибками")).closest("[role=alert]") as HTMLElement;
  expect(items(alert)).toEqual(["строка 3: done должен быть списком", "неизвестный ключ «hook»"]);
  // Предупреждение стоит выше блоков правил.
  const done = block("workflow-done");
  expect(alert.compareDocumentPosition(done) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(done).getByText("Не заданы")).toBeTruthy();
  expect(within(block("workflow-hooks")).getByText("npm ci")).toBeTruthy();
  expect(within(block("workflow-text")).getByText("Текст не задан")).toBeTruthy();
});

test("вкладка «Правила»: файла нет — «Правил нет», черновик из сервиса текстом и «Скопировать»", async () => {
  const { calls } = api({
    "GET /api/projects/1/workflow": NO_WORKFLOW,
    "POST /api/projects/inspect": inspection({ workflow_draft: DRAFT }),
  });
  const user = userEvent.setup();
  renderAt("/p/1/overview?tab=rules");
  expect(await screen.findByText("Правил нет")).toBeTruthy();
  expect(block("workflow-done")).toBeNull();
  expect(screen.queryByRole("region", { name: "Черновик правил" })).toBeNull();

  await user.click(screen.getByRole("button", { name: "Предложить черновик" }));
  const draft = await screen.findByRole("region", { name: "Черновик правил" });
  expect(draft.querySelector("pre")!.textContent).toBe(DRAFT);
  const changing = calls.filter((c) => c.method !== "GET");
  expect(changing[0]!.body).toEqual({ path: project({ id: 1 }).path });
  await user.click(within(draft).getByRole("button", { name: "Скопировать" }));
  expect(await within(draft).findByText("Скопировано")).toBeTruthy();
  expect(await navigator.clipboard.readText()).toBe(DRAFT);
  // Сайт в git не пишет: кроме осмотра папки, изменяющих запросов нет.
  expect(calls.filter((c) => c.method !== "GET").map((c) => c.url)).toEqual(["/api/projects/inspect"]);
});

test("вкладка «Правила»: ошибка загрузки — сообщение с повтором; сервис не дал черновик — подсказка", async () => {
  let fail = true;
  api({
    "GET /api/projects/1/workflow": () => (fail ? json({ error: "нет доступа к репозиторию" }, 500) : json(NO_WORKFLOW)),
    "POST /api/projects/inspect": inspection(),
  });
  const user = userEvent.setup();
  renderAt("/p/1/overview?tab=rules");
  expect(await screen.findByText(/Не удалось загрузить/)).toBeTruthy();
  fail = false;
  await user.click(screen.getByRole("button", { name: "Повторить" }));
  await user.click(await screen.findByRole("button", { name: "Предложить черновик" }));
  expect(await screen.findByText(/Сервис не предложил черновик/)).toBeTruthy();
});

test("блок «Чат за неделю»: есть темы — строка с ценой владельцу и ссылкой на отчёт", async () => {
  const { calls } = api({ "GET /api/projects/1/room/topics": [roomTopic()], "GET /api/projects/1/room/metrics": roomMetrics() });
  renderAt("/p/1/overview");
  await waitFor(() => expect(slot("chat-week-text")).toBe("14 обращений · среднее 6 ч · 2 возврата · $3.10"));
  const row = document.querySelector("[data-slot=chat-week]") as HTMLElement;
  expect(within(row).getByRole("link", { name: "Отчёт" }).getAttribute("href")).toBe("/p/1/chat/report");
  // период по умолчанию сервиса — неделя
  expect(calls.find((c) => c.url.startsWith("/api/projects/1/room/metrics"))!.url).toBe("/api/projects/1/room/metrics");
});

test("блок «Чат за неделю»: участнику без цены, без тем — не показывается", async () => {
  api({ "GET /api/projects/1/room/topics": [roomTopic()], "GET /api/projects/1/room/metrics": roomMetricsNoCost() });
  renderAt("/p/1/overview");
  await waitFor(() => expect(slot("chat-week-text")).toBe("14 обращений · среднее 6 ч · 2 возврата"));
  cleanup();
  const { calls } = api();
  renderAt("/p/1/overview");
  await waitFor(() => expect(slot("summary-waiting")).toBe("4"));
  await waitFor(() => expect(calls.some((c) => c.url === "/api/projects/1/room/topics")).toBe(true));
  expect(document.querySelector("[data-slot=chat-week]")).toBeNull();
  expect(calls.some((c) => c.url.startsWith("/api/projects/1/room/metrics"))).toBe(false);
});
