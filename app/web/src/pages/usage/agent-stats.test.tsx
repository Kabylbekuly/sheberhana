import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentStats as AgentStatsData } from "@sheberhana/shared";
import { json, mockApi } from "../../test/helpers.tsx";
import { AgentStats } from "./AgentStats.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const DATA: AgentStatsData = {
  period: "week",
  by_agent: [{ key: "auto-1", work_s: 3600, wait_s: 600, idle_s: 0, runs: 3 }],
  by_engine: [{ key: "claude", work_s: 30, wait_s: 0, idle_s: 30, runs: 2 }],
  by_area: [{ area: "WEB", tasks: 4, done_tasks: 3, no_return_tasks: 2, no_return_share: 0.5, avg_cost_usd: 1.234 }],
};

function view(period: "week" | "all" = "week", project?: number) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AgentStats period={period} project={project} />
    </QueryClientProvider>,
  );
}

test("свёрнут и не запрашивает данные до раскрытия", () => {
  const { calls } = mockApi({});
  view();
  expect(screen.getByRole("button", { name: "Сессии агентов" }).getAttribute("aria-expanded")).toBe("false");
  expect(calls).toEqual([]);
});

test("после раскрытия — три таблицы со временем и долями", async () => {
  const { calls } = mockApi({ "GET /api/usage/agent-stats": DATA });
  view("all", 2);
  fireEvent.click(screen.getByRole("button", { name: "Сессии агентов" }));
  const agents = await screen.findByRole("table", { name: "По агентам" });
  expect(calls[0]!.url).toBe("/api/usage/agent-stats?period=all&project=2");
  const row = within(agents).getByText("auto-1").closest("tr")!;
  expect(row.textContent).toContain("1 ч 00 мин · 86%");
  expect(row.textContent).toContain("10 мин 00 с · 14%");
  const engines = screen.getByRole("table", { name: "По движкам" });
  expect(within(engines).getByText("claude").closest("tr")!.textContent).toContain("30 с · 50%");
  const area = screen.getByRole("table", { name: "Цена задачи по виду работы" });
  const a = within(area).getByText("WEB").closest("tr")!;
  expect(a.textContent).toContain("50%");
  expect(a.textContent).toContain("$1.23");
});

test("пустое состояние", async () => {
  mockApi({ "GET /api/usage/agent-stats": { period: "week", by_agent: [], by_engine: [], by_area: [] } });
  view();
  fireEvent.click(screen.getByRole("button", { name: "Сессии агентов" }));
  expect(await screen.findByText("Нет данных о сессиях за выбранный период.")).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
});

test("ошибка запроса", async () => {
  mockApi({ "GET /api/usage/agent-stats": () => json({ error: "boom", message: "сломалось" }, 500) });
  view();
  fireEvent.click(screen.getByRole("button", { name: "Сессии агентов" }));
  expect(await screen.findByText("Не удалось загрузить сессии агентов")).toBeTruthy();
});
