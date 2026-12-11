import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { LookAround, LookSuggestion } from "@sheberhana/shared";
import { mockApi, newClient, sent } from "../../test/helpers.tsx";
import { LookAroundBadge, LookAroundBlock } from "./LookAround.tsx";

function sug(over: Partial<LookSuggestion> = {}): LookSuggestion {
  return {
    id: "queue_idle:3",
    rule: "queue_idle",
    project_id: 3,
    project_name: "Jaqyn",
    task_id: "SPR-9-WEB-ADD_REQUEST_TIMEOUT",
    title: "Очередь «Jaqyn» простаивает 22 ч",
    why: "Исполнителей 0 из 2, а 5 задач готовы к работе.",
    ask: "Взять следующую незаблокированную SPR-9-WEB-ADD_REQUEST_TIMEOUT?",
    action: { kind: "start_next", project_id: 3, task_id: "SPR-9-WEB-ADD_REQUEST_TIMEOUT" },
    score: 90,
    fingerprint: "f",
    status: "open",
    created: "2026-12-09 12:00:00",
    ...over,
  };
}

function look(over: Partial<LookAround> = {}): LookAround {
  return {
    now: "2026-12-09 12:00:00",
    running: false,
    last_run: { at: "2026-12-09 11:58:00", ms: 40, found: 4, error: "", by: "schedule" },
    interval_min: 30,
    llm: false,
    suggestions: [
      sug(),
      sug({
        id: "unmerged_stale:1",
        rule: "unmerged_stale",
        project_id: 1,
        project_name: "sheberhana",
        task_id: null,
        title: "3 задачи «sheberhana» закрыты, но не влиты",
        why: "Самая старая ждёт слияния 11 ч.",
        ask: "Влить все 3?",
        action: { kind: "merge", project_id: 1 },
      }),
    ],
    hidden: 0,
    restart_pending: false,
    ...over,
  };
}

function show(node: React.ReactNode) {
  return render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("блок: заголовок, почему и кнопка-действие у каждого предложения", async () => {
  mockApi({ "GET /api/look-around": look() });
  show(<LookAroundBlock />);
  const item = (await screen.findByText("Очередь «Jaqyn» простаивает 22 ч")).closest("li")!;
  expect(within(item).getByText("Исполнителей 0 из 2, а 5 задач готовы к работе.")).toBeTruthy();
  expect(within(item).getByRole("button", { name: "Взять следующую незаблокированную SPR-9-WEB-ADD_REQUEST_TIMEOUT?" })).toBeTruthy();
  expect(within(item).getByRole("button", { name: "Не сейчас" })).toBeTruthy();
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(screen.getByRole("heading", { name: "Осмотр" })).toBeTruthy();
});

test("кнопка шлёт act с id и показывает итог; «Не сейчас» шлёт dismiss и убирает предложение", async () => {
  const after = look();
  after.suggestions[0] = { ...after.suggestions[0]!, status: "done", result: "SPR-9-WEB-ADD_REQUEST_TIMEOUT: запущен исполнитель auto-1" };
  const { calls } = mockApi({
    "GET /api/look-around": look(),
    "GET /api/dashboard": {},
    "POST /api/look-around/act": { ok: true, text: "запущен", look: after },
    "POST /api/look-around/dismiss": look({ suggestions: [after.suggestions[0]!], hidden: 1 }),
  });
  show(<LookAroundBlock />);
  await userEvent.click(await screen.findByRole("button", { name: /Взять следующую/ }));
  await waitFor(() => expect(sent(calls, "POST", "/api/look-around/act")).toHaveLength(1));
  expect(sent(calls, "POST", "/api/look-around/act")[0]!.body).toEqual({ id: "queue_idle:3" });
  expect(await screen.findByText("Сделано: SPR-9-WEB-ADD_REQUEST_TIMEOUT: запущен исполнитель auto-1")).toBeTruthy();

  const merge = screen.getByText("3 задачи «sheberhana» закрыты, но не влиты").closest("li")!;
  await userEvent.click(within(merge).getByRole("button", { name: "Не сейчас" }));
  await waitFor(() => expect(sent(calls, "POST", "/api/look-around/dismiss")[0]?.body).toEqual({ id: "unmerged_stale:1" }));
  await waitFor(() => expect(screen.queryByText("3 задачи «sheberhana» закрыты, но не влиты")).toBeNull());
});

test("«Осмотреть сейчас» шлёт run; нет предложений — «всё спокойно» с числом отложенных", async () => {
  const { calls } = mockApi({
    "GET /api/look-around": look(),
    "POST /api/look-around/run": look({ suggestions: [], hidden: 2 }),
  });
  show(<LookAroundBlock />);
  await userEvent.click(await screen.findByRole("button", { name: "Осмотреть сейчас" }));
  await waitFor(() => expect(sent(calls, "POST", "/api/look-around/run")).toHaveLength(1));
  expect(await screen.findByText("Всё спокойно; отложено «Не сейчас»: 2")).toBeTruthy();
});

test("ссылка-действие и отказ: open ведёт по адресу, failed показывает причину", async () => {
  mockApi({
    "GET /api/look-around": look({
      suggestions: [
        sug({ id: "plan_limit:claude", rule: "plan_limit", ask: "Открыть лимиты подписок", action: { kind: "open", project_id: 0, href: "/usage" } }),
        sug({ id: "hold_stale:1:X", rule: "hold_stale", status: "failed", result: "X уже не на паузе" }),
      ],
    }),
  });
  show(<LookAroundBlock />);
  expect((await screen.findByRole("link", { name: "Открыть лимиты подписок" })).getAttribute("href")).toBe("/usage");
  expect(screen.getByText("Не получилось: X уже не на паузе")).toBeTruthy();
});

test("значок в строке состояния: число открытых предложений и ссылка на блок", async () => {
  mockApi({ "GET /api/look-around": look() });
  show(<LookAroundBadge />);
  const link = await screen.findByRole("link", { name: "Осмотр: предложений 2" });
  expect(link.getAttribute("href")).toBe("/#look-around");
  expect(within(link).getByText("2")).toBeTruthy();
});

test("detail: строки списком под «почему»; без detail списка нет", async () => {
  mockApi({
    "GET /api/look-around": look({
      suggestions: [sug({ detail: ["Маршрут: GET /api/tasks", "Запрос: SELECT 1"] }), sug({ id: "x:2", title: "Другое" })],
    }),
  });
  show(<LookAroundBlock />);
  const withDetail = (await screen.findByText("Очередь «Jaqyn» простаивает 22 ч")).closest("li")!;
  const lines = withDetail.querySelectorAll("[data-detail] li");
  expect(Array.from(lines).map((l) => l.textContent)).toEqual(["Маршрут: GET /api/tasks", "Запрос: SELECT 1"]);
  const without = screen.getByText("Другое").closest("li")!;
  expect(without.querySelector("[data-detail]")).toBeNull();
});
