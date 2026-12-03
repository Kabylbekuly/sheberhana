import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { mockApi, newClient } from "../../../test/helpers.tsx";
import { dashboard, dashboardProject } from "../../../test/fixtures.ts";
import { DashboardProjects } from "./DashboardOverview.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

function show(data: unknown) {
  mockApi({ "GET /api/dashboard": data });
  return render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="/" element={<DashboardProjects />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const LONG = "очень длинный текст последнего события, который не помещается в одну строку карточки";

const DATA = dashboard({
  projects: [
    dashboardProject({ id: 7, name: "gamma", state: "waiting", waiting: 2 }),
    dashboardProject({
      id: 3,
      name: "alpha",
      state: "working",
      counts: { draft: 1, new: 2, work: 3, review: 4, hold: 5, done: 6, old: 0 },
      last_event: { time: "2026-11-20 10:05:00", kind: "take", who: "dev-9", text: LONG, task_id: "SPR-1-WEB-ADD_Z" },
    }),
    dashboardProject({ id: 5, name: "beta", state: "idle", path_exists: false, agents: [], last_event: null }),
  ],
  totals: { projects: 3, working: 4, waiting: 2, idle: 5, error: 1, agents: 6, usage_today: { cost_usd: 1.5, tokens: 1_200_000 } },
});

test("карточки в порядке ответа, состояние подписью", async () => {
  show(DATA);
  await screen.findByText("gamma");
  const names = screen.getAllByRole("link", { name: /^(gamma|alpha|beta)$/ }).map((a) => a.textContent);
  expect(names).toEqual(["gamma", "alpha", "beta"]);
  expect(screen.getByText("ждёт меня")).toBeTruthy();
  expect(screen.getByText("работает")).toBeTruthy();
});

test("полоса статусов показывает те же числа, что counts", async () => {
  show(DATA);
  await screen.findByText("alpha");
  const card = screen.getByRole("link", { name: "alpha" }).closest("li") as HTMLElement;
  const bar = within(card).getByRole("img");
  expect(bar.getAttribute("aria-label")).toBe(
    "черновики 1 (5%), новые 2 (10%), в работе 3 (14%), на проверке 4 (19%), пауза 5 (24%), готово 6 (29%)",
  );
  const legend = within(card).getAllByRole("listitem").map((li) => li.textContent);
  expect(legend).toEqual(expect.arrayContaining(["черновики1", "новые2", "в работе3", "на проверке4", "пауза5", "готово6"]));
});

test("«ждёт вас» — ссылка на блок с фильтром проекта, расход, событие, кнопки", async () => {
  show(DATA);
  await screen.findByText("gamma");
  const card = screen.getByRole("link", { name: "gamma" }).closest("li") as HTMLElement;
  expect(within(card).getByRole("link", { name: "ждёт вас: 2" }).getAttribute("href")).toBe("/?project=7#dashboard-waiting");
  expect(within(card).getByText("расход сегодня $0.50")).toBeTruthy();
  expect(within(card).getByRole("link", { name: "Доска" }).getAttribute("href")).toBe("/p/7");
  expect(within(card).getByRole("link", { name: "День" }).getAttribute("href")).toBe("/p/7/day");
  expect(within(card).getByRole("link", { name: "Запуск" }).getAttribute("href")).toBe("/p/7/agents");
  const alpha = screen.getByRole("link", { name: "alpha" }).closest("li") as HTMLElement;
  expect(within(alpha).getByText("взял")).toBeTruthy();
  expect(within(alpha).getByText("dev-9")).toBeTruthy();
  expect(within(alpha).getByText("в работу")).toBeTruthy();
  expect(screen.getByRole("link", { name: "SPR-1-WEB-ADD_Z" }).getAttribute("href")).toBe("/p/3/tasks/SPR-1-WEB-ADD_Z");
});

test("последнее событие «влито» — фраза «в main» без хеша коммита и хвоста журнала", async () => {
  show(
    dashboard({
      projects: [
        dashboardProject({
          id: 4,
          name: "delta",
          last_event: {
            time: "2026-11-20 11:00:00",
            kind: "merged",
            who: "sheber",
            text: "влита в main (коммит abc1234), ветка и рабочая копия удалены",
            task_id: "SPR-2-WEB-FIX_Y",
          },
        }),
      ],
    }),
  );
  const card = (await screen.findByRole("link", { name: "delta" })).closest("li") as HTMLElement;
  expect(within(card).getByText("влито")).toBeTruthy();
  expect(within(card).getByText("в main")).toBeTruthy();
  expect(card.textContent).not.toContain("abc1234");
  expect(card.textContent).not.toContain("рабочая копия");
});

test("нажатие на карточку открывает проект", async () => {
  show(DATA);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("link", { name: "alpha" }));
  await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/p/3"));
});

test("проект без папки — «папка не найдена»", async () => {
  show(DATA);
  await screen.findByText("beta");
  expect(screen.getAllByText("папка не найдена")).toHaveLength(1);
});

test("загрузка — скелетон", async () => {
  mockApi({ "GET /api/dashboard": () => new Promise<Response>(() => {}) });
  const { container } = render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter>
        <DashboardProjects />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(container.querySelector("[role=status]")).toBeTruthy();
});
