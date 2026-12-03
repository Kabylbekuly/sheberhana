import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { Home } from "@sheberhana/shared";
import { qk } from "../../../api.ts";
import { mockApi, newClient } from "../../../test/helpers.tsx";
import { dashboard } from "../../../test/fixtures.ts";
import { DAYS_OPEN_KEY, DayLine, Days14, TopAgents, UsageFold, USAGE_OPEN_KEY, WhoDoesWhat } from "./HomeBlocks.tsx";
import { avgMinutes, dayCountsText, deltaText, minutesText } from "./home-format.ts";

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const counts = (o: Partial<Home["today"]> = {}) => ({ created: 0, taken: 0, merged: 0, held: 0, returned: 0, ...o });

function home(over: Partial<Home> = {}): Home {
  const days = Array.from({ length: 14 }, (_, i) => ({
    date: `2026-11-${String(13 + i).padStart(2, "0")}`,
    merged: i === 13 ? 3 : 0,
    returned: 0,
    avg_minutes: i === 13 ? 90 : 0,
    cost_usd: 0,
  }));
  return {
    date: "2026-11-26",
    project_id: null,
    today: counts({ merged: 5, taken: 2, created: 3, held: 0 }),
    yesterday: counts({ merged: 3, taken: 3, created: 3, held: 1 }),
    days,
    live: [],
    top_agents: [],
    usage_today: { cost_usd: 1.5, tokens: 1_200_000 },
    usage_14d: { cost_usd: 9, tokens: 5_000_000 },
    ...over,
  };
}

function show(ui: React.ReactNode, routes: Record<string, unknown>, client = newClient()) {
  const api = mockApi({ "GET /api/dashboard": dashboard(), ...routes });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...api, ...view, client };
}

test("разница с вчера: ↑, ↓, так же", () => {
  expect(deltaText(5, 3)).toMatchObject({ sign: "↑", text: "2", dir: "up" });
  expect(deltaText(2, 3)).toMatchObject({ sign: "↓", text: "1", dir: "down" });
  expect(deltaText(3, 3)).toMatchObject({ sign: "", text: "так же", dir: "same" });
});

test("среднее время: взвешено числом влитых; нет влитых — прочерк", () => {
  expect(minutesText(avgMinutes(home().days))).toBe("1 ч 30 мин");
  expect(minutesText(avgMinutes(home({ days: home().days.map((d) => ({ ...d, merged: 0 })) }).days))).toBe("—");
  expect(minutesText(42)).toBe("42 мин");
});

test("строка дня: «сегодня: влито 5 · …», рядом мелко вчера к этому часу; стрелки — против того же часа", async () => {
  show(<DayLine />, { "GET /api/dashboard/home": home() });
  const line = await screen.findByTestId("day-line");
  expect(line.textContent).toContain("сегодня:");
  const count = (k: string) => line.querySelector(`[data-count=${k}]`) as HTMLElement;
  expect(count("merged").textContent).toBe("влито 5↑ больше на 2");
  expect(count("merged").querySelector("[data-delta]")?.className).toContain("text-success");
  expect(count("taken").textContent).toContain("взято 2↓ меньше на 1");
  expect(count("created").querySelector("[data-delta]")).toBeNull();
  // меньше пауз — хорошо: стрелка вниз у «на паузе» зелёная
  expect(count("held").querySelector("[data-delta]")?.className).toContain("text-success");
  expect(within(line).getByText("вчера к этому часу: влито 3 · взято 3 · создано 3 · на паузе 1")).toBeTruthy();
  expect(document.querySelectorAll("[data-tile]")).toHaveLength(0);
});

test("строка дня утром: полный вчерашний день не даёт красных стрелок — только подсказка", async () => {
  show(<DayLine />, {
    "GET /api/dashboard/home": home({
      today: counts({ merged: 1 }),
      yesterday: counts({ merged: 1 }),
      yesterday_full: counts({ merged: 11, taken: 18, created: 24, held: 4 }),
    }),
  });
  const line = await screen.findByTestId("day-line");
  expect(line.querySelectorAll("[data-delta]")).toHaveLength(0);
  expect(line.querySelector(".text-destructive")).toBeNull();
  expect(within(line).getByTitle("весь вчерашний день: влито 11 · взято 18 · создано 24 · на паузе 4")).toBeTruthy();
});

test("строка дня: ошибка — сообщение и «Повторить»", async () => {
  show(<DayLine />, {
    "GET /api/dashboard/home": () =>
      new Response(JSON.stringify({ error: "boom", message: "нет базы" }), { status: 500, headers: { "Content-Type": "application/json" } }),
  });
  expect(await screen.findByText("Не удалось загрузить строку дня")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Повторить" })).toBeTruthy();
});

test("dayCountsText: влито · взято · создано · на паузе", () => {
  expect(dayCountsText(counts({ merged: 11, taken: 18, created: 24, held: 4 }))).toBe("влито 11 · взято 18 · создано 24 · на паузе 4");
});

test("«Кто что делает»: пусто — «Никто не работает» и «Запустить» к проекту с новыми задачами", async () => {
  show(<WhoDoesWhat onShowFeed={() => {}} />, { "GET /api/dashboard/home": home() });
  expect(await screen.findByText("Никто не работает")).toBeTruthy();
  expect((await screen.findByRole("link", { name: "Запустить" })).getAttribute("href")).toBe("/p/1/agents");
  expect(screen.queryByRole("button", { name: "Остановить всё" })).toBeNull();
});

test("«Кто что делает»: проект стоит — строка со ссылкой на вопрос, без «Запустить»", async () => {
  const stalls = [
    {
      project_id: 1,
      project_name: "Kelisti",
      waiting: 14,
      reason: "question" as const,
      task_id: "KEL-1-WEB-ASK",
      text: "14 новых ждут ответа на вопрос в KEL-1-WEB-ASK",
    },
  ];
  show(<WhoDoesWhat onShowFeed={() => {}} />, {
    "GET /api/dashboard": dashboard({ stalls }),
    "GET /api/dashboard/home": home(),
  });
  const link = await screen.findByRole("link", { name: "14 новых ждут ответа на вопрос в KEL-1-WEB-ASK" });
  expect(link.getAttribute("href")).toBe("/p/1/tasks/KEL-1-WEB-ASK");
  expect(link.closest("li")?.textContent).toBe("Kelisti стоит: 14 новых ждут ответа на вопрос в KEL-1-WEB-ASK");
  expect(screen.getByText("Никто не работает")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Запустить" })).toBeNull();
});

test("«Кто что делает»: новых задач нет — «Запустить» не показывается", async () => {
  const p = dashboard().projects[0]!;
  show(<WhoDoesWhat onShowFeed={() => {}} />, {
    "GET /api/dashboard": dashboard({ projects: [{ ...p, counts: { ...p.counts, new: 0 } }] }),
    "GET /api/dashboard/home": home(),
  });
  expect(await screen.findByText("Никто не работает")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("link", { name: "Запустить" })).toBeNull());
  expect(screen.queryByRole("list", { name: "Почему стоит" })).toBeNull();
});

test("«Кто что делает»: строка «роль · модель» → задача · проект, остановка исполнителя и всех", async () => {
  const live = [
    {
      project_id: 2,
      project_name: "beta",
      runner: "dev-1",
      task_id: "SPR-1-WEB-ADD_X",
      task_title: "Добавить",
      since: "2026-11-26 10:00:00",
      label: "Бэкенд · Sonnet",
      agent_id: 4,
      role: "worker",
    },
  ];
  const { calls } = show(<WhoDoesWhat onShowFeed={() => {}} />, {
    "GET /api/dashboard/home": home({ live: live as Home["live"] }),
    "POST /api/runners/stop": { stopped: [{ project_id: 2, name: "beta" }] },
    "POST /api/projects/2/runners/stop": { stopped: ["dev-1"] },
  });
  const user = userEvent.setup();
  expect(await screen.findByText("Бэкенд · Sonnet")).toBeTruthy();
  expect(screen.getByRole("link", { name: "SPR-1-WEB-ADD_X" }).getAttribute("href")).toBe("/p/2/tasks/SPR-1-WEB-ADD_X");
  expect(screen.getByRole("link", { name: "beta" }).getAttribute("href")).toBe("/p/2");
  await user.click(screen.getByRole("button", { name: "Остановить Бэкенд · Sonnet" }));
  await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.includes("/projects/2/"))).toBe(true));
  await user.click(screen.getByRole("button", { name: "Остановить всё" }));
  await user.click((await screen.findAllByRole("button", { name: "Остановить всё" })).at(-1)!);
  await waitFor(() => expect(calls.some((c) => c.url === "/api/runners/stop")).toBe(true));
});

test("«Вся лента» вызывает показ ленты", async () => {
  const onShow = vi.fn();
  show(<WhoDoesWhat onShowFeed={onShow} />, { "GET /api/dashboard/home": home() });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Вся лента" }));
  expect(onShow).toHaveBeenCalled();
});

test("«За 14 дней»: свёрнут; раскрытый — 14 столбиков, подпись при фокусе, среднее время числом", async () => {
  show(<Days14 />, { "GET /api/dashboard/home": home() });
  const btn = screen.getByRole("button", { name: "За 14 дней" });
  expect(btn.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("Влито по дням")).toBeNull();
  await userEvent.setup().click(btn);
  expect(localStorage.getItem(DAYS_OPEN_KEY)).toBe("1");
  await screen.findByText("Влито по дням");
  expect(screen.getAllByTestId("bar")).toHaveLength(14);
  expect(screen.getByTestId("avg-minutes").textContent).toBe("1 ч 30 мин");
  expect(screen.getByRole("img", { name: /Возвраты/ })).toBeTruthy();
  screen.getByRole("button", { name: "26.11: влито 3" }).focus();
  await waitFor(() => expect(screen.getAllByText("26.11: влито 3").length).toBeGreaterThan(0));
});

test("«Оценки агентов»: топ со звёздами, % с первого раза и ссылкой на рейтинг", async () => {
  const top = [
    { key: "a:4", agent_id: 4, label: "Бэкенд · Sonnet", owner_stars: 4.5, first_time_pct: 80, merged: 5 },
    { key: "m:x", agent_id: null, label: "haiku", owner_stars: null, first_time_pct: 50, merged: 2 },
  ];
  show(<TopAgents />, { "GET /api/dashboard/home": home({ top_agents: top }) });
  expect(await screen.findByText("Бэкенд · Sonnet")).toBeTruthy();
  expect(screen.getByText("80% с первого раза")).toBeTruthy();
  expect(screen.getByLabelText("Бэкенд · Sonnet: 4.5 из 5")).toBeTruthy();
  expect(screen.getByText("haiku")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Весь рейтинг" }).getAttribute("href")).toBe("/ratings");
});

test("«Оценки агентов»: пусто — одна строка с подсказкой", async () => {
  show(<TopAgents />, { "GET /api/dashboard/home": home() });
  expect(await screen.findByText(/Оценок пока нет/)).toBeTruthy();
  expect(screen.queryByRole("list")).toBeNull();
});

test("расход свёрнут; клик раскрывает и запоминается в браузере", async () => {
  const routes = {
    "GET /api/dashboard/home": home(),
    "GET /api/quota": { now: "2026-11-26 12:00:00", engines: [] },
  };
  show(<UsageFold />, routes);
  const user = userEvent.setup();
  const btn = screen.getByRole("button", { name: "Расход и токены" });
  expect(btn.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("За 14 дней")).toBeNull();
  await user.click(btn);
  expect(btn.getAttribute("aria-expanded")).toBe("true");
  expect(await screen.findByText("$9.00")).toBeTruthy();
  expect(screen.getByText("$1.50")).toBeTruthy();
  expect(localStorage.getItem(USAGE_OPEN_KEY)).toBe("1");
  cleanup();
  show(<UsageFold />, routes);
  expect(screen.getByRole("button", { name: "Расход и токены" }).getAttribute("aria-expanded")).toBe("true");
});

test("инвалидация ключа главной перечитывает данные", async () => {
  let n = 0;
  const { client, calls } = show(<DayLine />, {
    "GET /api/dashboard/home": () => new Response(JSON.stringify(home({ today: counts({ merged: ++n }) })), { headers: { "Content-Type": "application/json" } }),
  });
  const merged = () => document.querySelector("[data-testid=day-line] [data-count=merged]")?.textContent ?? "";
  await waitFor(() => expect(merged()).toMatch(/^влито 1/));
  await client.invalidateQueries({ queryKey: qk.dashboard() });
  await waitFor(() => expect(merged()).toMatch(/^влито 2/));
  expect(calls.filter((c) => c.url === "/api/dashboard/home")).toHaveLength(2);
});
