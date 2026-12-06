import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { json, mockApi, newClient, type ApiCall } from "../../../test/helpers.tsx";
import { dashboard, dashboardProject, feedItem, feedPage } from "../../../test/fixtures.ts";
import { DecisionFeed } from "./DecisionFeed.tsx";
import { pickOption } from "../../../test/select.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const DASH = dashboard({ projects: [dashboardProject(), dashboardProject({ id: 2, name: "beta" })] });

function setup(feed: unknown) {
  const api = mockApi({ "GET /api/dashboard": DASH, "GET /api/agents": [], "GET /api/dashboard/feed": feed });
  render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter>
        <DecisionFeed />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return api;
}

const feedCalls = (calls: ApiCall[]) => calls.filter((c) => c.url.startsWith("/api/dashboard/feed"));
const last = (calls: ApiCall[]) => feedCalls(calls).at(-1)!.url;

test("строки разных видов с подписями; у завершённого запуска — итог и цена", async () => {
  setup(
    feedPage({
      items: [
        feedItem({ id: "e:1", kind: "approve" }),
        feedItem({ id: "e:2", kind: "bounced", text: "конфликт" }),
        feedItem({ id: "e:3", kind: "hold", text: "что делать?" }),
        feedItem({
          id: "rf:5",
          kind: "run_finished",
          who: "dev-1",
          text: "запуск закончен",
          run: { id: 5, role: "worker", engine: "claude", model: "sonnet", status: "ok", seconds: 185, cost_usd: 0.274, tokens: 35000 },
        }),
      ],
    }),
  );
  const list = await screen.findByRole("list");
  expect(within(list).getAllByRole("listitem")).toHaveLength(4);
  for (const label of ["одобрил", "возврат при слиянии", "пауза", "запуск закончен"]) {
    expect(within(list).getAllByText(label).length).toBeGreaterThan(0);
  }
  const summary = within(list).getByText(/\$0\.27/);
  expect(summary.textContent).toContain("claude · sonnet");
  expect(summary.textContent).not.toContain("ok");
  expect(within(list).getByText("успешно")).toBeTruthy();
  expect(within(list).queryByText("ok")).toBeNull();
  expect(within(list).getAllByRole("link", { name: /SPR-1-WEB-ADD_X/ })[0].getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-ADD_X");
});

test("статус запуска: ошибка и остановлен — своими плашками", async () => {
  const run = { role: "worker" as const, engine: "claude", seconds: 10, cost_usd: 0.1 };
  setup(
    feedPage({
      items: [
        feedItem({ id: "rf:1", kind: "run_finished", text: "", run: { id: 1, status: "error", ...run } }),
        feedItem({ id: "rf:2", kind: "run_finished", text: "", run: { id: 2, status: "stopped", ...run } }),
      ],
    }),
  );
  const list = await screen.findByRole("list");
  expect(within(list).getByText("ошибка")).toBeTruthy();
  expect(within(list).getByText("остановлен")).toBeTruthy();
});

test("неизвестный статус запуска и имена из прототипа показываются как есть", async () => {
  const run = { role: "worker" as const, engine: "claude", seconds: 10, cost_usd: 0.1 };
  setup(
    feedPage({
      items: [
        feedItem({ id: "rf:1", kind: "run_finished", text: "", run: { id: 1, status: "constructor", ...run } }),
        feedItem({ id: "rf:2", kind: "run_finished", text: "", run: { id: 2, status: "toString", ...run } }),
        feedItem({ id: "rf:3", kind: "run_finished", text: "", run: { id: 3, status: "__proto__", ...run } }),
        feedItem({ id: "rf:4", kind: "run_finished", text: "", run: { id: 4, status: "timeout", ...run } }),
      ],
    }),
  );
  const list = await screen.findByRole("list");
  for (const status of ["constructor", "toString", "__proto__", "timeout"]) {
    const badge = within(list).getByText(status);
    expect(badge.className).toContain("text-muted-foreground");
  }
});

test("слияние: «Влита в main», короткий хеш; служебный хвост не показывается", async () => {
  setup(
    feedPage({
      items: [
        feedItem({
          id: "e:9",
          kind: "merged",
          text: "влита в main (коммит 34a52521f0e3c9b8), ветка и рабочая копия удалены",
        }),
      ],
    }),
  );
  const list = await screen.findByRole("list");
  expect(within(list).getByText("Влита в main")).toBeTruthy();
  expect(within(list).getByText("34a5252")).toBeTruthy();
  expect(within(list).queryByText(/ветка и рабочая копия удалены/)).toBeNull();
  expect(within(list).queryByText(/34a52521f0e3c9b8/)).toBeNull();
});

test("префиксы «HOLD:» и «DONE:» в начале текста убираются", async () => {
  setup(
    feedPage({
      items: [
        feedItem({ id: "e:1", kind: "hold", text: "HOLD: что делать?" }),
        feedItem({ id: "e:2", kind: "done", text: "DONE: всё готово" }),
      ],
    }),
  );
  const list = await screen.findByRole("list");
  expect(within(list).getByText("что делать?")).toBeTruthy();
  expect(within(list).getByText("всё готово")).toBeTruthy();
  expect(within(list).queryByText(/HOLD:|DONE:/)).toBeNull();
});

test("длинный текст сворачивается; «ещё» — с aria-expanded и переключается", async () => {
  setup(feedPage({ items: [feedItem({ text: "очень длинный текст ".repeat(20) })] }));
  const user = userEvent.setup();
  const more = await screen.findByRole("button", { name: "ещё" });
  expect(more.getAttribute("aria-expanded")).toBe("false");
  await user.click(more);
  const less = screen.getByRole("button", { name: "свернуть" });
  expect(less.getAttribute("aria-expanded")).toBe("true");
});

test("фильтры проекта, агента и вида меняют параметры запроса", async () => {
  const { calls } = setup(feedPage({ items: [feedItem({ who: "dev-1" })] }));
  const user = userEvent.setup();
  await screen.findByRole("list");
  expect(last(calls)).toBe("/api/dashboard/feed?limit=30");
  await pickOption(user, await screen.findByLabelText("Проект"), "2");
  await waitFor(() => expect(last(calls)).toContain("project=2"));
  await pickOption(user, screen.getByLabelText("Агент"), "dev-1");
  await waitFor(() => expect(last(calls)).toContain("agent=dev-1"));
  await user.click(screen.getByRole("radio", { name: "Решения" }));
  await waitFor(() => expect(last(calls)).toContain("kind=take,done,to_review,approve,reject,merged,bounced"));
  expect(last(calls)).toContain("project=2");
  expect(last(calls)).toContain("agent=dev-1");
});

test("«Показать раньше» шлёт before и дописывает строки; без курсора кнопки нет", async () => {
  const { calls } = setup((req: Request) =>
    new URL(req.url).searchParams.get("before") === "c1"
      ? json(feedPage({ items: [feedItem({ id: "e:2", text: "старое" })], next_before: null }))
      : json(feedPage({ items: [feedItem({ id: "e:1", text: "новое" })], next_before: "c1" })),
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Показать раньше" }));
  await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));
  expect(last(calls)).toContain("before=c1");
  expect(screen.queryByRole("button", { name: "Показать раньше" })).toBeNull();
});

test("пусто: без фильтра и с фильтром со сбросом", async () => {
  const { calls } = setup(feedPage({ items: [] }));
  const user = userEvent.setup();
  await screen.findByText("Событий нет");
  await user.click(screen.getByRole("radio", { name: "Заметки" }));
  await screen.findByText("По этому фильтру событий нет");
  expect(last(calls)).toContain("kind=note");
  await user.click(screen.getByRole("button", { name: "Сбросить фильтр" }));
  await screen.findByText("Событий нет");
  expect(last(calls)).toBe("/api/dashboard/feed?limit=30");
});
