import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { matchRoutes, type RouteObject } from "react-router";
import { routes } from "../routes.tsx";
import { json, renderAt } from "../test/helpers.tsx";
import { project } from "../test/fixtures.ts";
import { navGroups } from "./nav.ts";
import { pagePath, tabTitle } from "./path.ts";

const NAMES = { project: "sheberhana", object: "Объект" };

type Link = [label: string, to?: string];
const PROJECT: Link = ["sheberhana", "/p/7/overview"];
const BOARD: Link = ["Доска", "/p/7"];
const KB: Link = ["База знаний", "/p/7/kb"];
const AGENTS: Link = ["Роли и агенты", "/agents"];
/** Чаты, оркестры и планы — в общем разделе «Идеи»: звено ведёт на «Идеи» с фильтром по проекту. */
const IDEAS: Link = ["Идеи", "/ideas?project=7"];

/**
 * Адрес из `routes.tsx` → пример адреса, путь (звенья выше страницы) и заголовок.
 * `redirect` — старый адрес, который ведёт на другую страницу (там свой путь).
 */
const EXPECTED: Record<string, { url: string; crumbs: Link[]; title: string; redirect?: string }> = {
  "": { url: "/", crumbs: [], title: "Панель" },
  // ушедшие из меню страницы (SPR-65) перенаправляют: «Сегодня» и «Идеи» — в «Ждёт меня», проектные — на доску, граф — в «Документы»
  today: { url: "/today", crumbs: [], title: "Сегодня", redirect: "/" },
  "today/:date": { url: "/today/2026-11-25", crumbs: [["Сегодня", "/today"]], title: "Объект", redirect: "/" },
  board: { url: "/board", crumbs: [], title: "Общая доска" },
  projects: { url: "/projects", crumbs: [], title: "Проекты" },
  "projects/new": { url: "/projects/new", crumbs: [["Проекты", "/projects"]], title: "Подключить проект" },
  "projects/:pid/edit": { url: "/projects/7/edit", crumbs: [["Проекты", "/projects"], PROJECT], title: "Настройки" },
  "p/:pid": { url: "/p/7", crumbs: [PROJECT], title: "Доска" },
  // «О проекте» и «История» (через него) больше не страницы: оба адреса ведут на доску проекта
  "p/:pid/overview": { url: "/p/7/overview", crumbs: [["sheberhana"]], title: "О проекте", redirect: "/p/7" },
  "p/:pid/history": { url: "/p/7/history", crumbs: [PROJECT], title: "История", redirect: "/p/7" },
  "p/:pid/tasks/new": { url: "/p/7/tasks/new", crumbs: [PROJECT, BOARD], title: "Новая задача" },
  "p/:pid/tasks/quick": { url: "/p/7/tasks/quick", crumbs: [PROJECT, BOARD], title: "Новая задача" },
  "p/:pid/tasks/:id/edit": {
    url: "/p/7/tasks/SPR-1-X/edit",
    crumbs: [PROJECT, BOARD, ["SPR-1-X", "/p/7/tasks/SPR-1-X"]],
    title: "Правка",
  },
  "p/:pid/tasks/:id": { url: "/p/7/tasks/SPR-1-X", crumbs: [PROJECT, BOARD], title: "Объект" },
  "p/:pid/day": { url: "/p/7/day", crumbs: [PROJECT], title: "День", redirect: "/p/7" },
  "p/:pid/day/:date": {
    url: "/p/7/day/2026-11-25",
    crumbs: [PROJECT, ["День", "/p/7/day"]],
    title: "Объект",
    redirect: "/p/7",
  },
  ideas: { url: "/ideas", crumbs: [], title: "Идеи", redirect: "/" },
  "ideas/:key": { url: "/ideas/orchestra:6", crumbs: [["Идеи", "/ideas"]], title: "Объект", redirect: "/" },
  "p/:pid/plans": { url: "/p/7/plans", crumbs: [PROJECT], title: "Идеи", redirect: "/p/7" },
  "p/:pid/plans/:id": { url: "/p/7/plans/3", crumbs: [PROJECT, IDEAS], title: "Объект" },
  "p/:pid/orchestras": { url: "/p/7/orchestras", crumbs: [PROJECT], title: "Идеи", redirect: "/p/7" },
  "p/:pid/orchestras/:id": { url: "/p/7/orchestras/3", crumbs: [PROJECT, IDEAS], title: "Объект" },
  "p/:pid/orchestras/:id/summary": {
    url: "/p/7/orchestras/3/summary",
    crumbs: [PROJECT, IDEAS, ["Объект", "/p/7/orchestras/3"]],
    title: "Итог",
  },
  "p/:pid/chats": { url: "/p/7/chats", crumbs: [PROJECT], title: "Идеи", redirect: "/p/7" },
  // старая идея: перенесённого чата сервис не знает (в тесте — ошибка 404) — чаты проекта
  "p/:pid/chats/:id": { url: "/p/7/chats/3", crumbs: [PROJECT, IDEAS], title: "Объект", redirect: "/p/7" },
  "p/:pid/search": { url: "/p/7/search", crumbs: [PROJECT], title: "Поиск по запускам" },
  "p/:pid/kb": { url: "/p/7/kb", crumbs: [PROJECT], title: "База знаний" },
  "p/:pid/kb/trash": { url: "/p/7/kb/trash", crumbs: [PROJECT, KB], title: "Корзина" },
  "p/:pid/kb/questions": { url: "/p/7/kb/questions", crumbs: [PROJECT, KB], title: "Вопросы владельцу" },
  "p/:pid/kb/decisions": { url: "/p/7/kb/decisions", crumbs: [PROJECT, KB], title: "Решения проекта" },
  "p/:pid/kb/decisions/new": {
    url: "/p/7/kb/decisions/new",
    crumbs: [PROJECT, KB, ["Решения проекта", "/p/7/kb/decisions"]],
    title: "Новое решение",
  },
  "p/:pid/kb/decisions/:num": {
    url: "/p/7/kb/decisions/3",
    crumbs: [PROJECT, KB, ["Решения проекта", "/p/7/kb/decisions"]],
    title: "ADR-3",
  },
  "p/:pid/kb/graph": { url: "/p/7/kb/graph", crumbs: [PROJECT], title: "Граф проекта", redirect: "/p/7/docs" },
  "p/:pid/chat": { url: "/p/7/chat", crumbs: [PROJECT], title: "Чат", redirect: "/p/7" },
  "p/:pid/chat/report": { url: "/p/7/chat/report", crumbs: [PROJECT, ["Чат", "/p/7/chat"]], title: "Отчёт", redirect: "/p/7" },
  "p/:pid/room/:num": { url: "/p/7/room/3", crumbs: [PROJECT, ["Чат", "/p/7/chat"]], title: "Объект", redirect: "/p/7" },
  "p/:pid/idea-source/:id": { url: "/p/7/idea-source/3", crumbs: [PROJECT], title: "Исходная идея" },
  "p/:pid/docs": { url: "/p/7/docs", crumbs: [PROJECT], title: "Документы" },
  "p/:pid/docs/:doc": { url: "/p/7/docs/3", crumbs: [PROJECT, ["Документы", "/p/7/docs"]], title: "Объект" },
  "p/:pid/c/:id": { url: "/p/7/c/3", crumbs: [PROJECT], title: "Объект" },
  "p/:pid/kb/new": { url: "/p/7/kb/new", crumbs: [PROJECT, KB], title: "Новая страница" },
  "p/:pid/kb/:page": { url: "/p/7/kb/3", crumbs: [PROJECT, KB], title: "Объект" },
  "p/:pid/kb/:page/edit": { url: "/p/7/kb/3/edit", crumbs: [PROJECT, KB, ["Объект", "/p/7/kb/3"]], title: "Правка" },
  "p/:pid/kb/:page/history": { url: "/p/7/kb/3/history", crumbs: [PROJECT, KB, ["Объект", "/p/7/kb/3"]], title: "История" },
  "p/:pid/agents": { url: "/p/7/agents", crumbs: [PROJECT], title: "Исполнители" },
  roles: { url: "/roles", crumbs: [], title: "Роли" },
  models: { url: "/models", crumbs: [], title: "Модели" },
  routing: { url: "/routing", crumbs: [], title: "Выбор модели" },
  limits: { url: "/limits", crumbs: [], title: "Лимиты движков" },
  backup: { url: "/backup", crumbs: [], title: "Резервная копия" },
  notifications: { url: "/notifications", crumbs: [], title: "Уведомления" },
  "notifications/all": { url: "/notifications/all", crumbs: [["Уведомления", "/notifications"]], title: "Все уведомления" },
  agents: { url: "/agents", crumbs: [], title: "Роли и агенты" },
  "agents/new": { url: "/agents/new", crumbs: [AGENTS], title: "Новый агент" },
  "agents/:id/edit": { url: "/agents/3/edit", crumbs: [AGENTS, ["Объект", "/agents/3"]], title: "Правка" },
  "agents/:id": { url: "/agents/3", crumbs: [AGENTS], title: "Объект" },
  ratings: { url: "/ratings", crumbs: [], title: "Рейтинг" },
  "ratings/exams/:id": { url: "/ratings/exams/3", crumbs: [["Рейтинг", "/ratings"]], title: "Объект" },
  "mcp-keys": { url: "/mcp-keys", crumbs: [], title: "Внешние ИИ" },
  audit: { url: "/audit", crumbs: [], title: "Журнал" },
  people: { url: "/people", crumbs: [], title: "Люди" },
  "people/:id": { url: "/people/3", crumbs: [["Люди", "/people"]], title: "Объект" },
  // «Настройки» — вкладки по прежним адресам; общий адрес ведёт на первую вкладку или на названную
  settings: { url: "/settings", crumbs: [], title: "Настройки", redirect: "/roles" },
  "settings/:tab": { url: "/settings/models", crumbs: [], title: "Настройки", redirect: "/models" },
  engines: { url: "/engines", crumbs: [], title: "Движки", redirect: "/models" },
  usage: { url: "/usage", crumbs: [], title: "Расход" },
  "login/:code": { url: "/login/abc", crumbs: [], title: "Вход" },
  "*": { url: "/nope/at/all", crumbs: [], title: "Нет такой страницы" },
};

/** Все адреса сайта, как они записаны в `routes.tsx` (с адресами внутри обёрток без своего пути, как «Настройки»). */
const flat = (list: RouteObject[]): RouteObject[] => list.flatMap((r) => (r.path === undefined && !r.index ? flat(r.children ?? []) : [r]));
const PATTERNS = flat(routes[0]?.children ?? []).map((r) => (r.index ? "" : (r.path ?? "")));

/** Шаблон маршрута, под который попадает адрес. */
const patternOf = (url: string) => {
  const leaf = matchRoutes(routes, url)?.at(-1)?.route;
  return leaf?.index ? "" : leaf?.path;
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  localStorage.clear();
});

test("у каждого адреса из routes.tsx есть ожидаемый путь, лишних нет", () => {
  expect(PATTERNS.length).toBeGreaterThan(30);
  expect([...PATTERNS].sort()).toEqual(Object.keys(EXPECTED).sort());
  // пример адреса и правда попадает на свой маршрут
  for (const [pattern, { url }] of Object.entries(EXPECTED)) expect([url, patternOf(url)]).toEqual([url, pattern]);
});

test.each(PATTERNS)("путь шапки: «%s»", (pattern) => {
  const want = EXPECTED[pattern]!;
  const got = pagePath(want.url, NAMES);
  expect(got.crumbs.map((c) => (c.to === undefined ? [c.label] : [c.label, c.to]))).toEqual(want.crumbs);
  expect(got.title).toBe(want.title);
  expect(got.pid).toBe(want.url.includes("/7") ? 7 : null);

  // звенья не повторяются — ни подписью, ни адресом; текущей страницы среди ссылок нет
  const labels = [...got.crumbs.map((c) => c.label), got.title];
  expect(new Set(labels).size).toBe(labels.length);
  const links = got.crumbs.flatMap((c) => (c.to === undefined ? [] : [c.to]));
  expect(new Set(links).size).toBe(links.length);
  expect(links).not.toContain(want.url);
  // каждое звено ведёт на существующую страницу, а путь проекта начинается с проекта и не уходит в чужие разделы
  for (const to of links) expect([to, patternOf(to)]).not.toEqual([to, "*"]);
  if (want.url.startsWith("/p/7")) {
    expect(got.crumbs[0]?.label).toBe("sheberhana");
    // единственный общий раздел в пути проекта — «Идеи», и то с фильтром по этому проекту
    for (const to of links) expect(to.startsWith("/p/7") || to === "/ideas?project=7").toBe(true);
  }
});

test("путь: пока имён нет — запасные по адресу; неизвестный адрес — без пути", () => {
  expect(pagePath("/p/7/kb/3/edit")).toEqual({
    crumbs: [
      { label: "Проект 7", to: "/p/7/overview" },
      { label: "База знаний", to: "/p/7/kb" },
      { label: "Страница 3", to: "/p/7/kb/3" },
    ],
    title: "Правка",
    pid: 7,
  });
  expect(pagePath("/p/7/tasks/SPR-1-%D0%90").title).toBe("SPR-1-А");
  expect(pagePath("/p/7/plans/3").title).toBe("План №3");
  expect(pagePath("/p/7/orchestras/3").title).toBe("Оркестр №3");
  expect(pagePath("/p/7/orchestras/3/summary")).toEqual({
    crumbs: [
      { label: "Проект 7", to: "/p/7/overview" },
      { label: "Идеи", to: "/ideas?project=7" },
      { label: "Оркестр №3", to: "/p/7/orchestras/3" },
    ],
    title: "Итог",
    pid: 7,
  });
  expect(pagePath("/p/7/chats/3")).toEqual({
    crumbs: [
      { label: "Проект 7", to: "/p/7/overview" },
      { label: "Идеи", to: "/ideas?project=7" },
    ],
    title: "Чат №3",
    pid: 7,
  });
  expect(pagePath("/p/7/docs/3")).toEqual({
    crumbs: [
      { label: "Проект 7", to: "/p/7/overview" },
      { label: "Документы", to: "/p/7/docs" },
    ],
    title: "Документ",
    pid: 7,
  });
  expect(pagePath("/ideas/orchestra:6")).toEqual({ crumbs: [{ label: "Идеи", to: "/ideas" }], title: "Идея", pid: null });
  expect(pagePath("/ideas/orchestra:6/x").title).toBe("Нет такой страницы");
  expect(pagePath("/agents/3").title).toBe("Агент");
  expect(pagePath("/people/3").title).toBe("Человек №3");
  expect(pagePath("/today/2026-11-25").title).toBe("2026-11-25");
  for (const url of ["/p/x", "/p/7/nope", "/p/7/kb/3/edit/more", "/p/7/orchestras/3/nope", "/p/7/chats/3/nope", "/roles/1", "/projects/7", "/agents/3/edit/x", "/notifications/x", "/notifications/all/x"]) {
    expect(pagePath(url)).toEqual({ crumbs: [], title: "Нет такой страницы", pid: null });
  }
  expect(tabTitle("Доска", "sheberhana")).toBe("Доска — sheberhana — SHEBERHANA");
  expect(tabTitle("Модели")).toBe("Модели — SHEBERHANA");
});

/** Сервис отвечает только списком проектов и состоянием: страницы показывают шапку и без своих данных. */
function bareApi(extra?: (url: URL) => Response | null) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input instanceof Request ? input.url : input), "http://localhost");
      calls.push(url.pathname + url.search);
      const custom = extra?.(url);
      if (custom) return custom;
      if (url.pathname === "/api/projects") return json([project({ id: 7, name: "sheberhana" })]);
      if (url.pathname === "/api/health") return json({ ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } });
      return json({ error: "not_found", message: "нет данных" }, 404);
    }),
  );
  return { calls };
}

test.each(PATTERNS)("страница «%s»: один h1 — заголовок страницы, вкладка совпадает с ним, логотип не заголовок", async (pattern) => {
  bareApi();
  const { url, redirect } = EXPECTED[pattern]!;
  const { router } = renderAt(url);
  // старый адрес сначала переводит на новую страницу — дальше проверяется она
  const at = redirect ?? url;
  await waitFor(() => expect(router.state.location.pathname + router.state.location.search).toBe(at));
  const final = redirect ? EXPECTED[patternOf(redirect) ?? ""]! : EXPECTED[pattern]!;
  const h1 = await screen.findByRole("heading", { level: 1 });
  expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  expect(h1.closest("[data-slot=page-header]")).toBeTruthy();
  expect(h1.textContent).not.toBe("SHEBERHANA");
  expect(h1.textContent).not.toBe("");
  for (const logo of document.querySelectorAll("[data-slot=logo]")) expect(logo.tagName).toBe("DIV");

  // вкладка: <страница> — <проект> — SHEBERHANA; имя проекта — когда адрес внутри проекта
  const inProject = pagePath(router.state.location.pathname).pid !== null;
  await waitFor(() => expect(document.title).toBe(tabTitle(h1.textContent ?? "", inProject ? "sheberhana" : undefined)));

  // путь шапки — тот же, что даёт функция пути, и последнее звено (заголовок) в нём не повторяется
  const nav = screen.queryByRole("navigation", { name: "Путь" });
  const shown = nav ? [...nav.querySelectorAll("a")].map((a) => a.getAttribute("href")) : [];
  expect(shown).toEqual(final.crumbs.flatMap((c) => (c[1] === undefined ? [] : [c[1]])));
  const labels = nav ? [...nav.querySelectorAll("a")].map((a) => a.textContent) : [];
  expect(labels).not.toContain(h1.textContent);
});

const MIGRATED_IDEA_CHAT = {
  id: 8,
  project_id: 7,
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

/**
 * Дополнительные варианты перенаправлений старых адресов (базовые 17 шаблонов — в `EXPECTED` выше):
 * параметры запроса, вкладки «Настроек» (включая неизвестную) и перенесённый чат старой идеи.
 */
const REDIRECT_CASES: {
  from: string;
  to: string;
  note: string;
  ideaChats?: Response;
  expectCall?: string;
}[] = [
  { from: "/ideas?project=7", to: "/p/7", note: "«Идеи» с проектом — на доску проекта" },
  { from: "/ideas?project=7&new=plan", to: "/p/7", note: "«Идеи» с проектом и new=plan — на доску проекта" },
  { from: "/settings/limits", to: "/limits", note: "вкладка «Настроек» /settings/limits" },
  { from: "/settings/ratings", to: "/ratings", note: "вкладка «Настроек» /settings/ratings" },
  { from: "/settings/engines", to: "/models", note: "движки объединены с моделями" },
  { from: "/settings/agents", to: "/agents", note: "старый адрес шаблонов агентов" },
  { from: "/settings/nope", to: "/roles", note: "неизвестная вкладка «Настроек» — на первую" },
  {
    from: "/p/7/chats/3",
    to: "/p/7/c/8",
    note: "старая идея с перенесённым чатом (source=idea:3)",
    ideaChats: json([MIGRATED_IDEA_CHAT]),
    expectCall: "/api/projects/7/chats?source=idea%3A3",
  },
  {
    from: "/p/7/chats/3",
    to: "/p/7",
    note: "старая идея без перенесённого чата (пустой ответ)",
    ideaChats: json([]),
  },
  {
    from: "/p/7/chats/3",
    to: "/p/7",
    note: "старая идея при сбое запроса (500)",
    ideaChats: new Response("{}", { status: 500 }),
  },
];

test.each(REDIRECT_CASES)("перенаправление ($note): $from → $to", async ({ from, to, ideaChats, expectCall }) => {
  const { calls } = bareApi((url) =>
    ideaChats && url.pathname === "/api/projects/7/chats" && url.search === "?source=idea%3A3" ? ideaChats.clone() : null,
  );
  const { router } = renderAt(from);
  await waitFor(() => expect(router.state.location.pathname + router.state.location.search).toBe(to));
  if (expectCall) expect(calls).toContain(expectCall);
});

/** Разделы и действия, ушедшие из меню и палитры команд (SPR-65 и вкладки «О проекте»). */
const GONE_FROM_PALETTE = [
  "Сегодня",
  "Идеи",
  "Чат",
  "Граф",
  "Граф проекта",
  "Проект",
  "Новый план",
  "История",
  "Дорожная карта",
  "Дерево",
] as const;

test("ушедших разделов и действий нет ни в главной группе меню, ни в палитре команд (с проектом и без)", async () => {
  const stats = { waiting: 0, ideas: 4, inFlight: 0, agents: 2 };
  for (const pid of [null, 7]) {
    const labels = navGroups(pid, stats)[0]!.items.map((i) => i.label);
    for (const gone of GONE_FROM_PALETTE) expect(labels).not.toContain(gone);
  }
  const user = userEvent.setup();
  for (const url of ["/p/7", "/usage"]) {
    bareApi();
    const { unmount } = renderAt(url);
    await screen.findByRole("heading", { level: 1 });
    await user.keyboard("{Control>}k{/Control}");
    await screen.findByRole("dialog", { name: "Поиск и команды" });
    const opts = screen.getAllByRole("option").map((o) => o.textContent ?? "");
    for (const gone of GONE_FROM_PALETTE) expect(opts).not.toContain(gone);
    unmount();
    cleanup();
  }
});
