import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt } from "../test/helpers.tsx";
import { dashboard, dashboardAgent, dashboardProject, engineQuota, project, quota, quotaPeriod } from "../test/fixtures.ts";
import { saveLastProject } from "./project.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const PROJECTS = [project({ id: 1, name: "alpha" }), project({ id: 2, name: "beta", path: "/work/beta" })];

/** Панель: в alpha работают двое и потрачено $0.84, в beta — один и $0.30; ждёт меня 5 + 7. */
const DASH = dashboard({
  projects: [
    dashboardProject({
      id: 1,
      name: "alpha",
      waiting: 5,
      agents: [dashboardAgent({ name: "dev-1" }), dashboardAgent({ name: "dev-2" })],
      usage_today: { cost_usd: 0.84, tokens: 1200 },
    }),
    dashboardProject({
      id: 2,
      name: "beta",
      waiting: 7,
      agents: [dashboardAgent({ project_id: 2, name: "dev-3" })],
      usage_today: { cost_usd: 0.3, tokens: 500 },
    }),
  ],
  totals: { ...dashboard().totals, agents: 3, usage_today: { cost_usd: 1.14, tokens: 1700 } },
});

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const live = () => document.querySelector<HTMLAnchorElement>("[data-slot=live-status]");
const waiting = () => document.querySelector<HTMLAnchorElement>("[data-slot=waiting-count]");

// «Нет такой страницы» — настоящая шапка без запросов страницы; проект берётся последний открытый
const URL_ = "/nope";

test("с проектом: его исполнители, расход — в подсказке, ссылка на «Исполнителей»; «Ждёт меня» — по всем проектам", async () => {
  mockApi({ "GET /api/health": HEALTH, "GET /api/projects": PROJECTS, "GET /api/dashboard": DASH });
  saveLastProject(1);
  renderAt(URL_);
  await waitFor(() => expect(live()?.getAttribute("href")).toBe("/p/1/agents"));
  expect(live()!.getAttribute("aria-label")).toBe("Живой статус, alpha: 2 работают");
  expect(live()!.textContent).toBe("2 работают");
  expect(live()!.getAttribute("title")).toBe("alpha: 2 работают, расход сегодня $0.84");
  expect(live()!.dataset.live).toBe("true");
  expect(waiting()!.textContent).toBe("12");
  expect(waiting()!.getAttribute("href")).toBe("/");
  expect(waiting()!.getAttribute("aria-label")).toBe("Ждёт меня: 12");
  expect(waiting()!.dataset.tone).toBe("attention");
  // всё это — в шапке страницы, справа от заголовка
  const header = screen.getByRole("heading", { level: 1 }).closest("header")!;
  expect(header.contains(live())).toBe(true);
  expect(header.contains(waiting())).toBe(true);
});

const limit = () => document.querySelector<HTMLAnchorElement>("[data-slot=quota-status]");

test("лимит недели: ниже 80 % не виден; с 80 % — жёлтый, с 95 % — красный; самый занятый движок, сброс в подсказке", async () => {
  const week = (used_pct: number | null, resets_at: string | null = null) =>
    quotaPeriod({ used_pct, left_pct: used_pct === null ? null : 100 - used_pct, resets_at });
  const withQuota = (claude: number, codex: number) => {
    mockApi({
      "GET /api/health": HEALTH,
      "GET /api/projects": PROJECTS,
      "GET /api/dashboard": DASH,
      "GET /api/quota": quota({
        engines: [
          engineQuota({ engine: "claude", week: week(claude, "2026-12-04 17:00:00") }),
          engineQuota({ engine: "codex", week: week(codex) }),
        ],
      }),
    });
    saveLastProject(1);
    renderAt(URL_);
  };
  withQuota(66, 12.3);
  await waitFor(() => expect(live()).toBeTruthy());
  expect(limit()).toBeNull();
  // расход в шапке больше не пишется: ни долларов, ни «% недели»
  expect(live()!.textContent).toBe("2 работают");
  cleanup();
  withQuota(85, 12.3);
  await waitFor(() => expect(limit()).toBeTruthy());
  expect(limit()!.dataset.tone).toBe("warn");
  expect(limit()!.textContent).toBe("лимит 85%");
  expect(limit()!.getAttribute("href")).toBe("/usage");
  expect(limit()!.getAttribute("title")).toBe("Недельный лимит claude: использовано 85%, сброс 04.12 17:00");
  cleanup();
  withQuota(40, 97);
  await waitFor(() => expect(limit()).toBeTruthy());
  expect(limit()!.dataset.tone).toBe("over");
  expect(limit()!.getAttribute("title")).toBe("Недельный лимит codex: использовано 97%");
});

test("без проекта: числа по всем проектам, ссылка на «Сегодня»", async () => {
  mockApi({ "GET /api/health": HEALTH, "GET /api/projects": PROJECTS, "GET /api/dashboard": DASH });
  renderAt(URL_);
  await waitFor(() => expect(live()?.getAttribute("aria-label")).toBe("Живой статус, все проекты: 3 работают"));
  expect(live()!.getAttribute("href")).toBe("/today");
  expect(live()!.getAttribute("title")).toBe("все проекты: 3 работают, расход сегодня $1.14");
});

test("никто не работает и никто не ждёт: правая часть шапки пустая; один исполнитель — «работает»", async () => {
  const quiet = dashboard({
    projects: [dashboardProject({ id: 1, agents: [], waiting: 0, usage_today: { cost_usd: 0, tokens: 0 } })],
  });
  mockApi({ "GET /api/health": HEALTH, "GET /api/projects": PROJECTS, "GET /api/dashboard": quiet });
  saveLastProject(1);
  renderAt(URL_);
  await waitFor(() => expect(screen.getByRole("heading", { level: 1 })).toBeTruthy());
  await waitFor(() => expect(document.querySelector("[data-slot=page-status]")).toBeTruthy());
  expect(live()).toBeNull();
  expect(waiting()).toBeNull();
  cleanup();
  mockApi({ "GET /api/health": HEALTH, "GET /api/projects": PROJECTS, "GET /api/dashboard": dashboard() });
  renderAt(URL_);
  await waitFor(() => expect(live()?.getAttribute("aria-label")).toBe("Живой статус, alpha: 1 работает"));
});

test("панель грузится — пусто, не загрузилась — «нет данных»; счётчика без данных нет", async () => {
  let fail: (r: Response) => void = () => {};
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": PROJECTS,
    "GET /api/dashboard": () => new Promise<Response>((resolve) => (fail = resolve)),
  });
  renderAt(URL_);
  await waitFor(() => expect(document.querySelector("[data-slot=page-status]")).toBeTruthy());
  expect(live()).toBeNull();
  expect(waiting()).toBeNull();
  fail(json({ error: "boom", message: "упало" }, 500));
  await waitFor(() => expect(live()?.textContent).toBe("нет данных"));
  expect(live()!.getAttribute("aria-label")).toBe("Живой статус: нет данных");
  expect(waiting()).toBeNull();
});

test("проекта из адреса нет на панели — чужих чисел не показываем", async () => {
  const one = dashboard({ projects: [dashboardProject({ id: 1, waiting: 3 })] });
  mockApi({ "GET /api/health": HEALTH, "GET /api/projects": PROJECTS, "GET /api/dashboard": one });
  saveLastProject(2);
  renderAt(URL_);
  await waitFor(() => expect(waiting()?.textContent).toBe("3"));
  expect(live()).toBeNull();
});

test("поиск в шапке открывает палитру команд", async () => {
  mockApi({ "GET /api/health": HEALTH, "GET /api/projects": PROJECTS, "GET /api/dashboard": DASH });
  const user = userEvent.setup();
  renderAt(URL_);
  await user.click(screen.getByRole("button", { name: "Поиск" }));
  expect(await screen.findByRole("dialog", { name: "Поиск и команды" })).toBeTruthy();
});

// --- колокольчик уведомлений

const bell = () => document.querySelector<HTMLButtonElement>("[data-slot=notifications-bell]");

function note(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    kind: "hold_question",
    project_id: 1,
    task_id: "SPR-1-WEB-A",
    title: "Вопрос по SPR-1-WEB-A",
    text: "какой цвет кнопки?",
    url: "/p/1/tasks/SPR-1-WEB-A",
    time: "2026-11-28 10:00:00",
    read: false,
    ...over,
  };
}

const BASE = { "GET /api/health": HEALTH, "GET /api/projects": PROJECTS, "GET /api/dashboard": DASH };

test("колокольчик — в боковом меню, не в шапке: есть непрочитанные — точка, число — в подсказке", async () => {
  mockApi({ ...BASE, "GET /api/notifications/unread-count": { count: 140 } });
  renderAt(URL_);
  await waitFor(() => expect(bell()?.getAttribute("aria-label")).toBe("Уведомления: 140 непрочитанных"));
  expect(bell()!.textContent).toBe("");
  expect(bell()!.querySelector("[data-slot=unread-dot]")).toBeTruthy();
  expect(bell()!.dataset.tone).toBe("attention");
  await waitFor(() => expect(waiting()).toBeTruthy());
  expect(bell()!.closest("header")).toBeNull();
  expect(bell()!.closest("[data-sidebar=sidebar]")).toBeTruthy();
  cleanup();
  mockApi({ ...BASE, "GET /api/notifications/unread-count": { count: 0 } });
  renderAt(URL_);
  await waitFor(() => expect(bell()?.getAttribute("aria-label")).toBe("Уведомления: 0 непрочитанных"));
  expect(bell()!.querySelector("[data-slot=unread-dot]")).toBeNull();
  expect(bell()!.dataset.tone).toBeUndefined();
});

test("поповер: последние 20 — вид, проект, заголовок, время; клик отмечает прочитанным и ведёт по url", async () => {
  const minutesAgo = (m: number) => {
    const d = new Date(Date.now() - m * 60_000);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  let unread = 1;
  const { calls } = mockApi({
    ...BASE,
    "GET /api/notifications/unread-count": () => json({ count: unread }),
    "GET /api/notifications": {
      items: [
        note({ time: minutesAgo(30) }),
        note({ id: 2, kind: "merged", project_id: 2, title: "Влито SPR-2", text: "", url: "/p/2", read: true }),
      ],
      next_before: null,
    },
    "POST /api/notifications/1/read": () => {
      unread = 0;
      return json(note({ read: true }));
    },
  });
  const user = userEvent.setup();
  const { router } = renderAt(URL_);
  await waitFor(() => expect(bell()?.getAttribute("aria-label")).toBe("Уведомления: 1 непрочитанных"));
  await user.click(bell()!);
  const list = await screen.findByRole("list", { name: "Последние уведомления" });
  expect(calls.some((c) => c.method === "GET" && c.url === "/api/notifications?limit=20")).toBe(true);
  const rows = [...list.querySelectorAll<HTMLAnchorElement>("[data-slot=notification]")];
  expect(rows.map((r) => r.dataset.read)).toEqual(["false", "true"]);
  expect(rows[0]!.textContent).toContain("Вопрос агента");
  expect(rows[0]!.textContent).toContain("alpha");
  expect(rows[0]!.textContent).toContain("Вопрос по SPR-1-WEB-A");
  expect(rows[0]!.textContent).toContain("30 мин назад");
  expect(rows[1]!.textContent).toContain("Влито");
  expect(rows[1]!.textContent).toContain("beta");
  expect(rows[0]!.getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-A");
  await user.click(rows[0]!);
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-1-WEB-A"));
  expect(calls.some((c) => c.method === "POST" && c.url === "/api/notifications/1/read")).toBe(true);
  // поповер закрылся, счётчик сразу 0
  await waitFor(() => expect(screen.queryByRole("list", { name: "Последние уведомления" })).toBeNull());
  await waitFor(() => expect(bell()?.getAttribute("aria-label")).toBe("Уведомления: 0 непрочитанных"));
});

test("поповер: «Прочитать все» обнуляет счётчик; пусто — «Уведомлений пока нет»; ошибка — с «Повторить»", async () => {
  let count = 3;
  let read = false;
  const { calls } = mockApi({
    ...BASE,
    "GET /api/notifications/unread-count": () => json({ count }),
    "GET /api/notifications": () =>
      json({ items: [note({ read }), note({ id: 2, read }), note({ id: 3, read })], next_before: null }),
    "POST /api/notifications/read-all": () => {
      count = 0;
      read = true;
      return json({ updated: 3 });
    },
  });
  const user = userEvent.setup();
  renderAt(URL_);
  await waitFor(() => expect(bell()?.getAttribute("aria-label")).toBe("Уведомления: 3 непрочитанных"));
  await user.click(bell()!);
  await screen.findByRole("list", { name: "Последние уведомления" });
  await user.click(screen.getByRole("button", { name: "Прочитать все" }));
  await waitFor(() => expect(bell()?.getAttribute("aria-label")).toBe("Уведомления: 0 непрочитанных"));
  expect(calls.some((c) => c.method === "POST" && c.url === "/api/notifications/read-all")).toBe(true);
  await waitFor(() =>
    expect([...document.querySelectorAll<HTMLElement>("[data-slot=notification]")].map((r) => r.dataset.read)).toEqual([
      "true",
      "true",
      "true",
    ]),
  );
  expect(screen.getByRole("link", { name: "Все уведомления" }).getAttribute("href")).toBe("/notifications/all");
  // в поповере «Настройки» ведут к настройке уведомлений; пункт меню «Настройки» — на общий адрес
  expect(screen.getAllByRole("link", { name: "Настройки" }).map((a) => a.getAttribute("href"))).toContain("/notifications");

  cleanup();
  mockApi({
    ...BASE,
    "GET /api/notifications/unread-count": { count: 0 },
    "GET /api/notifications": { items: [], next_before: null },
  });
  renderAt(URL_);
  await waitFor(() => expect(bell()).toBeTruthy());
  await user.click(bell()!);
  expect(await screen.findByText("Уведомлений пока нет")).toBeTruthy();

  cleanup();
  mockApi({
    ...BASE,
    "GET /api/notifications/unread-count": { count: 0 },
    "GET /api/notifications": () => json({ error: "boom", message: "упало" }, 500),
  });
  renderAt(URL_);
  await waitFor(() => expect(bell()).toBeTruthy());
  await user.click(bell()!);
  expect(await screen.findByRole("button", { name: "Повторить" })).toBeTruthy();
});
