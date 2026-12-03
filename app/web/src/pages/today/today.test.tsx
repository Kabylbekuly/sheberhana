import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi } from "../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../test/legacy-pages.tsx";
import { allDayList, allDayReport, dayList, project, task } from "../../test/fixtures.ts";

type Listener = (e: { type: string }) => void;
const listeners = new Set<Listener>();
vi.mock("../../events.ts", async (orig) => {
  const actual = await orig<typeof import("../../events.ts")>();
  return {
    ...actual,
    subscribeEvents: (fn: Listener) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
});

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const TODAY = "2026-11-25";

beforeEach(() => {
  localStorage.clear();
  listeners.clear();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 10, 25, 10, 0, 0) });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function api(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" }), project({ id: 2, name: "beta" })],
    "GET /api/days": allDayList(),
    [`GET /api/days/${TODAY}`]: allDayReport(TODAY, true),
    "GET /api/days/2026-11-24": allDayReport("2026-11-24"),
    "GET /api/launch": { launch: null },
    "GET /api/launch/settings": { concurrency: 2 },
    ...extra,
  });
}

test("/today: запрашивает сегодняшнюю дату, «Ждёт меня» — первый блок с задачами двух проектов", async () => {
  const { calls } = api();
  renderAt("/today");
  const plan = await screen.findByRole("region", { name: "План на сегодня" });
  expect(calls.some((c) => c.url === `/api/days/${TODAY}`)).toBe(true);
  expect(calls.some((c) => c.url === "/api/days?limit=30")).toBe(true);
  const names = within(plan)
    .getAllByRole("heading", { level: 4 })
    .map((h) => h.textContent?.split(" · ")[0]);
  expect(names[0]).toBe("Ждёт меня");
  expect(names).toEqual(["Ждёт меня", "В работе", "Можно брать", "Ждёт другого"]);
  const mine = within(plan).getByRole("region", { name: "Ждёт меня" });
  expect(within(mine).getByText("нужен макет")).toBeTruthy();
  expect(within(mine).getByText("нужно решение")).toBeTruthy();
  expect(within(mine).getByRole("link", { name: "alpha" }).getAttribute("href")).toBe("/today?project=1");
  expect(within(mine).getByRole("link", { name: "beta" }).getAttribute("href")).toBe("/today?project=2");
  expect(within(mine).getByRole("link", { name: /Правка шапки/ }).getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-FIX_C");
  expect(within(mine).getByRole("link", { name: /Согласовать схему/ }).getAttribute("href")).toBe("/p/2/tasks/SPR-2-API-FIX_G");
  const ready = within(plan).getByRole("region", { name: "Можно брать" });
  expect(within(ready).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual([
    "/today?project=1",
    "/p/1/tasks/SPR-1-WEB-ADD_R1",
    "/p/1/tasks/SPR-1-API-ADD_R2",
    "/today?project=2",
    "/p/2/tasks/SPR-2-WEB-ADD_F",
  ]);
  // заголовок — «Сегодня», дата — припиской рядом
  const h1 = screen.getByRole("heading", { level: 1, name: "Сегодня" });
  expect(h1.closest("header")?.textContent).toContain("среда, 25 ноября");
  await waitFor(() => expect(document.title).toBe("Сегодня — SHEBERHANA"));
});

test("/today/2026-11-25 — тоже сегодня, «Позже» выключена", async () => {
  api();
  renderAt(`/today/${TODAY}`);
  expect(await screen.findByRole("region", { name: "План на сегодня" })).toBeTruthy();
  expect((screen.getByRole("button", { name: "Позже →" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole("link", { name: "← Раньше" }).getAttribute("href")).toBe("/today/2026-11-24");
});

test("/today/2026-11-24: только «Сводка» и «Сделано», без плана", async () => {
  api();
  renderAt("/today/2026-11-24");
  expect(await screen.findByRole("region", { name: "Сводка" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "Сделано" })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "План на сегодня" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Ждёт меня" })).toBeNull();
  expect(screen.getByText("вчера")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Позже →" }).getAttribute("href")).toBe("/today");
  // прошлый день: путь «Сегодня › дата», и звено пути, и кнопка «Сегодня» ведут на /today
  const header = screen.getByRole("heading", { level: 1, name: "вторник, 24 ноября" }).closest("header") ?? document.body;
  const links = within(header).getAllByRole("link", { name: "Сегодня" });
  expect(links.map((a) => a.getAttribute("href"))).toEqual(["/today", "/today"]);
  expect(document.title).toBe("вторник, 24 ноября — SHEBERHANA");
});

test("сводка: итоги совпадают с образцом, под ними строка на каждый проект и две таблицы расхода", async () => {
  api();
  renderAt("/today/2026-11-24");
  const summary = await screen.findByRole("region", { name: "Сводка" });
  const totals = within(summary).getByRole("group", { name: "Итого" });
  const fig = (label: string) => within(totals).getByText(label).parentElement?.textContent;
  expect(fig("Готово")).toContain("3");
  expect(fig("Влито")).toContain("1");
  expect(fig("Возвратов")).toContain("1");
  expect(fig("Расход")).toContain("$15");
  const rows = within(within(summary).getByRole("table", { name: "По проектам" })).getAllByRole("row");
  expect(rows).toHaveLength(3);
  expect(rows[1]!.textContent).toContain("alpha");
  expect(rows[2]!.textContent).toContain("beta");
  expect(within(rows[1]!).getByRole("link", { name: "alpha" }).getAttribute("href")).toBe("/today/2026-11-24?project=1");
  const agents = within(summary).getByRole("table", { name: "Исполнитель" });
  expect(within(agents).getAllByRole("row")).toHaveLength(4);
  const models = within(summary).getByRole("table", { name: "Модель" });
  expect(within(models).getAllByRole("row")).toHaveLength(3);
});

test("«Этот проект»: день одного проекта — только его строки, свой список дней, даты листаются с фильтром", async () => {
  const { calls } = api({ "GET /api/projects/1/days": dayList() });
  renderAt("/today/2026-11-24?project=1");
  const summary = await screen.findByRole("region", { name: "Сводка" });
  const rows = within(within(summary).getByRole("table", { name: "По проектам" })).getAllByRole("row");
  expect(rows).toHaveLength(2);
  expect(rows[1]!.textContent).toContain("alpha");
  const scope = screen.getByRole("group", { name: "Какие проекты" });
  expect(within(scope).getByRole("link", { name: "Этот проект" }).getAttribute("aria-current")).toBe("page");
  expect(within(scope).getByRole("link", { name: "Все проекты" }).getAttribute("href")).toBe("/today/2026-11-24");
  expect(screen.getByRole("link", { name: "← Раньше" }).getAttribute("href")).toBe("/today/2026-11-23?project=1");
  // список дней — проекта, а не всех
  await screen.findByRole("navigation", { name: "Последние дни" });
  expect(calls.some((c) => c.url === "/api/projects/1/days?limit=30")).toBe(true);
  expect(calls.some((c) => c.url === "/api/days?limit=30")).toBe(false);
  expect(screen.getByRole("heading", { level: 1 }).closest("[data-slot=page-header]")?.textContent).toContain("alpha");
});

test("«Все проекты»: «Этот проект» ведёт в последний открытый проект, без него — недоступен", async () => {
  api();
  localStorage.setItem("sheberhana.project", "2");
  const { unmount } = renderAt("/today");
  const scope = await screen.findByRole("group", { name: "Какие проекты" });
  expect(within(scope).getByRole("link", { name: "Все проекты" }).getAttribute("aria-current")).toBe("page");
  await waitFor(() => expect(within(scope).getByRole("link", { name: "Этот проект" }).getAttribute("href")).toBe("/today?project=2"));
  unmount();
  localStorage.clear();
  renderAt("/today");
  const bare = await screen.findByRole("group", { name: "Какие проекты" });
  expect(within(bare).queryByRole("link", { name: "Этот проект" })).toBeNull();
  expect(within(bare).getByText("Этот проект").getAttribute("aria-disabled")).toBe("true");
});

test("«Этот проект» с проектом, которого нет в дне, — пустое состояние со ссылкой на все проекты", async () => {
  api({ "GET /api/projects/9/days": [] });
  renderAt("/today?project=9");
  expect(await screen.findByText("Этого проекта нет в дне")).toBeTruthy();
  expect(screen.getAllByRole("link", { name: "Все проекты" }).map((a) => a.getAttribute("href"))).toContain("/today");
});

const panelApi = (id: string, pid = 1) => {
  const t = task({ id, project_id: pid, title: "Задача из списка", status: "hold", hold_reason: "нужен макет" });
  return {
    [`GET /api/projects/${pid}`]: project({ id: pid }),
    [`GET /api/projects/${pid}/tasks`]: [t],
    [`GET /api/projects/${pid}/tasks?parent=${id}`]: [],
    [`GET /api/projects/${pid}/runners`]: [],
    [`GET /api/projects/${pid}/tasks/${id}`]: { ...t, body: `Описание ${id}`, events: [] },
  };
};

test("/today: клик по задаче открывает панель поверх дня и меняет адрес; Esc возвращает к списку", async () => {
  api(panelApi("SPR-1-WEB-FIX_C"));
  const user = userEvent.setup();
  const { router } = renderAt("/today");
  const mine = await screen.findByRole("region", { name: "Ждёт меня" });
  const link = within(mine).getByRole("link", { name: /Правка шапки/ });
  await user.click(link);
  const panel = await screen.findByRole("dialog");
  expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-1-WEB-FIX_C");
  expect(await within(panel).findByText("Описание SPR-1-WEB-FIX_C")).toBeTruthy();
  // день остался под панелью, ответить можно прямо из неё
  expect(screen.getByRole("region", { name: "План на сегодня" })).toBeTruthy();
  expect(within(panel).getByRole("button", { name: "Ответить" })).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(router.state.location.pathname).toBe("/today");
  expect(document.activeElement).toBe(link);
});

test("/today: Cmd/Ctrl+клик панель не открывает — ссылка остаётся за браузером; ссылка проекта ведёт на день проекта", async () => {
  api(panelApi("SPR-1-WEB-ADD_R1"));
  const user = userEvent.setup();
  const { router } = renderAt("/today");
  const ready = await screen.findByRole("region", { name: "Можно брать" });
  const link = within(ready).getAllByRole("link").find((a) => a.getAttribute("href") === "/p/1/tasks/SPR-1-WEB-ADD_R1")!;
  for (const mod of [{ metaKey: true }, { ctrlKey: true }]) {
    const ev = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...mod });
    act(() => void link.dispatchEvent(ev));
    expect(ev.defaultPrevented).toBe(false);
  }
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(router.state.location.pathname).toBe("/today");
  // обычный клик по той же ссылке — панель
  await user.click(link);
  expect(await screen.findByRole("dialog")).toBeTruthy();
  expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-1-WEB-ADD_R1");
});

test("/today/2026-11-24: задача из «Сделано» открывается панелью, фон — тот же день", async () => {
  api(panelApi("SPR-1-WEB-ADD_A"));
  const user = userEvent.setup();
  const { router } = renderAt("/today/2026-11-24");
  const done = await screen.findByRole("region", { name: "Сделано" });
  await user.click(within(done).getByRole("link", { name: /Кнопка сохранения/ }));
  expect(await screen.findByRole("dialog")).toBeTruthy();
  expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-1-WEB-ADD_A");
  expect(screen.getByRole("region", { name: "Сделано" })).toBeTruthy();
});

test("«Сделано»: по проектам, с отметкой «влита» / «не влита» и ссылками", async () => {
  api();
  renderAt("/today/2026-11-24");
  const done = await screen.findByRole("region", { name: "Сделано" });
  expect(within(done).getByRole("link", { name: "alpha" }).getAttribute("href")).toBe("/today/2026-11-24?project=1");
  expect(within(done).getByRole("link", { name: "beta" }).getAttribute("href")).toBe("/today/2026-11-24?project=2");
  expect(within(done).getByRole("link", { name: /Кнопка сохранения/ }).getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-ADD_A");
  expect(within(done).getByRole("link", { name: /Страница входа/ }).getAttribute("href")).toBe("/p/2/tasks/SPR-2-WEB-ADD_E");
  expect(within(done).getAllByText(/· влита/)).toHaveLength(2);
  expect(within(done).getAllByText(/· не влита/)).toHaveLength(1);
});

test("список последних дней со ссылками", async () => {
  api();
  renderAt("/today/2026-11-24");
  const nav = await screen.findByRole("navigation", { name: "Последние дни" });
  expect(within(nav).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual([
    "/today/2026-11-25",
    "/today/2026-11-24",
    "/today/2026-11-23",
  ]);
  expect(within(nav).getByRole("link", { name: /24 ноября/ }).getAttribute("aria-current")).toBe("page");
});

test("пустой день — «В этот день ничего не происходило»", async () => {
  const empty = allDayReport("2026-11-20", false, {
    totals: { done: 0, merged: 0, bounced: 0, usage: { tokens: 0, cost_usd: 0, runs: 0, by_agent: [], by_model: [] } },
    projects: [],
  });
  api({ "GET /api/days/2026-11-20": empty });
  renderAt("/today/2026-11-20");
  expect(await screen.findByText("В этот день ничего не происходило")).toBeTruthy();
});

test("ошибка сервиса — ErrorState, загрузка — LoadingState", async () => {
  api({ "GET /api/days/2026-11-24": () => json({ error: "сломалось" }, 500) });
  renderAt("/today/2026-11-24");
  expect(document.querySelector("[aria-busy=true], [data-slot=skeleton]")).toBeTruthy();
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByText("Не удалось загрузить день")).toBeTruthy();
});

test("неверная дата в адресе — подсказка без запроса", async () => {
  const { calls } = api();
  renderAt("/today/2026-02-30");
  expect(await screen.findByText("Такой даты нет")).toBeTruthy();
  expect(calls.some((c) => c.url.includes("days/2026-02-30"))).toBe(false);
});

test("сегодня обновляется по событиям, run.event игнорируется; прошлый день не подписан", async () => {
  const { calls } = api();
  renderAt("/today");
  await screen.findByRole("region", { name: "План на сегодня" });
  const count = () => calls.filter((c) => c.url === `/api/days/${TODAY}`).length;
  expect(count()).toBe(1);
  act(() => listeners.forEach((fn) => fn({ type: "run.event" })));
  expect(count()).toBe(1);
  act(() => listeners.forEach((fn) => fn({ type: "task.updated" })));
  await waitFor(() => expect(count()).toBeGreaterThan(1));
  cleanup();
  renderAt("/today/2026-11-24");
  await screen.findByRole("region", { name: "Сводка" });
  expect(listeners.size).toBe(0);
});
