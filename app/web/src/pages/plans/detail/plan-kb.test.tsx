import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt } from "../../../test/helpers.tsx";
import { kbProposalView, planDetail, project, projectRoutingView, run } from "../../../test/fixtures.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const PLAN = "/api/projects/1/plans/5";
const URL = "/p/1/plans/5";
const done = () => run({ id: 9, task_id: null, role: "lead", finished: "2026-11-20 10:05:00", status: "ok", exit_code: 0, seconds: 300 });
const base = () => ({
  "GET /api/health": HEALTH,
  "GET /api/projects": [project({ id: 1 })],
  "GET /api/projects/1/routing": projectRoutingView(),
  "GET /api/projects/1/runs/9/log": () => new Response("", { status: 200, headers: { "Content-Type": "text/plain" } }),
  [`GET ${PLAN}`]: planDetail({ run: done() }),
});

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const two = () => [
  kbProposalView({ id: 11, title: "Требования" }),
  kbProposalView({ id: 12, title: "Новая заметка", page_id: null, current: null, stale: true, diff: [{ op: "add", text: "Текст" }] }),
];

test("два предложения: блок, записи, знаки + и −, новая страница, stale", async () => {
  mockApi({ ...base(), [`GET ${PLAN}/kb`]: two() });
  renderAt(URL);
  expect(await screen.findByText("Предложенные правки базы знаний")).toBeTruthy();
  const items = await waitFor(() => {
    const l = document.querySelectorAll("[data-proposal]");
    expect(l.length).toBe(2);
    return Array.from(l) as HTMLElement[];
  });
  const first = within(items[0]!);
  expect(first.getByText("+")).toBeTruthy();
  expect(first.getByText("−")).toBeTruthy();
  expect(first.getByRole("link", { name: "Открыть страницу" }).getAttribute("href")).toBe("/p/1/kb/3");
  expect(first.queryByText(/изменилась после того/)).toBeNull();
  const second = within(items[1]!);
  expect(second.getByText("новая страница")).toBeTruthy();
  expect(second.getByText(/Страница изменилась после того, как lead её прочитал/)).toBeTruthy();
});

test("«Принять»: POST accept, затем «принята» и без кнопок", async () => {
  let list = [kbProposalView({ id: 11 })];
  const api = mockApi({
    ...base(),
    [`GET ${PLAN}/kb`]: () => json(list),
    "POST /api/projects/1/kb/proposals/11/accept": () => {
      list = [kbProposalView({ id: 11, status: "accepted" })];
      return json({ proposal: list[0], page: null });
    },
  });
  renderAt(URL);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Принять" }));
  expect(await screen.findByText("принята")).toBeTruthy();
  expect(api.calls.some((c) => c.method === "POST" && c.url === "/api/projects/1/kb/proposals/11/accept")).toBe(true);
  expect(screen.queryByRole("button", { name: "Принять" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Отклонить" })).toBeNull();
});

test("«Отклонить»: POST reject", async () => {
  let list = [kbProposalView({ id: 11 })];
  const api = mockApi({
    ...base(),
    [`GET ${PLAN}/kb`]: () => json(list),
    "POST /api/projects/1/kb/proposals/11/reject": () => {
      list = [kbProposalView({ id: 11, status: "rejected" })];
      return json({ proposal: list[0], page: null });
    },
  });
  renderAt(URL);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Отклонить" }));
  expect(await screen.findByText("отклонена")).toBeTruthy();
  expect(api.calls.some((c) => c.method === "POST" && c.url === "/api/projects/1/kb/proposals/11/reject")).toBe(true);
});

test("длинные участки без правок сворачиваются, кнопка раскрывает", async () => {
  const same = Array.from({ length: 10 }, (_, i) => ({ op: "same" as const, text: `строка ${i}` }));
  mockApi({
    ...base(),
    [`GET ${PLAN}/kb`]: [kbProposalView({ diff: [...same, { op: "add", text: "новое" }] })],
  });
  renderAt(URL);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "показать 7 строк" }));
  expect(screen.getByText("строка 0")).toBeTruthy();
});

test("без предложений блока нет", async () => {
  mockApi({ ...base(), [`GET ${PLAN}/kb`]: [] });
  renderAt(URL);
  await screen.findByText("Итог lead");
  await waitFor(() => expect(screen.queryByText("Предложенные правки базы знаний")).toBeNull());
});

test("ошибка запроса: InlineError в блоке, остальная страница на месте", async () => {
  mockApi({ ...base(), [`GET ${PLAN}/kb`]: () => json({ error: "internal", message: "сбой базы" }, 500) });
  renderAt(URL);
  expect(await screen.findByText("Правки не загрузились")).toBeTruthy();
  expect(screen.getByText("Итог lead")).toBeTruthy();
  expect(screen.getByText("Предложенные задачи")).toBeTruthy();
});
