import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OrchestraDetail } from "@sheberhana/shared";
import { FakeSocket, json, mockApi, renderAt } from "../../../test/helpers.tsx";
import { kbTree, orchestra, orchestraBuild, orchestraDetail, planDetail, project, task } from "../../../test/fixtures.ts";
import { planErrors, summaryAccess, swarmTaskCount } from "./summary-rules.ts";
import { pickOption, selectedValue } from "../../../test/select.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const BASE = {
  "GET /api/health": HEALTH,
  "GET /api/projects": [project({ id: 1, name: "alpha" })],
  "GET /api/projects/1": project({ id: 1, name: "alpha" }),
  "GET /api/projects/1/kb": kbTree({ pages: [] }),
  "GET /api/projects/1/tasks": [],
  "GET /api/agents": [],
  "GET /api/engines": [],
  "GET /api/models": [],
};
const URL = "/p/1/orchestras/7/summary";
const O = "/api/orchestras/7";

beforeEach(() => {
  FakeSocket.reset();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const PLAN_TASKS = [
  task({ id: "SPR-1-SERVER-ADD_MAIN", title: "Главная", scope: ["app/server/**"], plan_id: 5 }),
  task({ id: "SPR-1-SERVER-ADD_API", title: "API входа", scope: ["app/server/src/auth.ts"], parent_id: "SPR-1-SERVER-ADD_MAIN", plan_id: 5 }),
  task({ id: "SPR-1-WEB-ADD_LOGIN", title: "Форма входа", scope: ["app/web/src/login.tsx"], parent_id: "SPR-1-SERVER-ADD_MAIN", plan_id: 5 }),
  task({ id: "SPR-1-SERVER-ADD_MAIN_ASSEMBLE", title: "Сборка", scope: ["app/**"], parent_id: "SPR-1-SERVER-ADD_MAIN", plan_id: 5 }),
];
const PLAN = { "GET /api/projects/1/plans/5": planDetail({ tasks: PLAN_TASKS }) };

const ready = (over: Partial<OrchestraDetail> = {}) =>
  orchestraDetail({
    orchestra: orchestra({ status: "summary", main_task_id: "SPR-1-SERVER-ADD_MAIN" }),
    build: orchestraBuild({
      status: "summary",
      summary: "Итог второй сборки",
      spec: "# ТЗ\n\nВход по почте",
      contract: "POST /api/login",
      plan_id: 5,
    }),
    stage: "summary",
    result: { state: "ready", plan_id: 5, error: "" },
    ...over,
  });

async function open(detail: OrchestraDetail, extra: Record<string, unknown> = {}) {
  const api = mockApi({ ...BASE, ...PLAN, [`GET ${O}`]: detail, ...extra });
  const r = renderAt(URL);
  await screen.findByRole("region", { name: "Контракт" });
  return { ...api, ...r };
}

const region = (name: string) => screen.getByRole("region", { name });

test("разделы итога: цель, сборка, ТЗ, контракт, задачи, команда", async () => {
  await open(ready());
  expect(screen.getByText("Сделать вход по почте", { exact: false })).toBeTruthy();
  expect(document.querySelector('[data-part="build"]')?.textContent).toBe("Сборка 1");
  expect(within(region("ТЗ")).getByText("Вход по почте")).toBeTruthy();
  expect(within(region("Контракт")).getByText("POST /api/login")).toBeTruthy();
  const tasks = region("Задачи");
  expect(await within(tasks).findByText("API входа")).toBeTruthy();
  expect(within(tasks).getByText("Форма входа")).toBeTruthy();
  const team = region("Команда");
  expect(within(team).getByText("Аналитик")).toBeTruthy();
  expect(within(team).getByText("Бэкенд-разработчик")).toBeTruthy();
  expect(within(team).getByRole("button", { name: "Добавить роль" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Запустить рой" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Пересобрать чат" })).toBeTruthy();
  expect(document.querySelector('[data-part="view-only"]')).toBeNull();
});

test("правка роли: RoleEditor шлёт PATCH с новой инструкцией", async () => {
  const user = userEvent.setup();
  const { calls } = await open(ready(), {
    [`PATCH ${O}/roles/analyst`]: () => json(ready().roles[0]),
  });
  await user.click(screen.getByRole("button", { name: "Править роль Аналитик" }));
  const form = screen.getByRole("form", { name: "Правка роли «Аналитик»" });
  const field = within(form).getByLabelText("Инструкция");
  await user.clear(field);
  await user.type(field, "Спроси про SSO");
  await user.click(within(form).getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
  expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ instruction: "Спроси про SSO" });
});

test("пересобрать «продолжить»: текст и режим в теле, переход на страницу оркестра", async () => {
  const user = userEvent.setup();
  const { calls, router } = await open(ready(), {
    [`POST ${O}/rebuild`]: () => json(orchestraDetail({ orchestra: orchestra({ status: "running" }) })),
  });
  await user.type(screen.getByLabelText("Что поменять"), "Добавь вход через SSO");
  expect(screen.getByRole("radio", { name: "Продолжить" }).getAttribute("aria-checked")).toBe("true");
  await user.click(screen.getByRole("button", { name: "Пересобрать чат" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByText("Добавь вход через SSO")).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Пересобрать" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/orchestras/7"));
  expect(calls.find((c) => c.url === `${O}/rebuild`)?.body).toEqual({ mode: "continue", text: "Добавь вход через SSO" });
});

test("пересобрать «с нуля»: новая сборка последней, прошлая доступна в сравнении", async () => {
  const user = userEvent.setup();
  let current = ready();
  const second = orchestraDetail({
    orchestra: orchestra({ status: "running" }),
    build: orchestraBuild({ id: 12, number: 2, status: "running" }),
    builds: [
      { number: 1, status: "rebuilt" },
      { number: 2, status: "running" },
    ],
  });
  const { calls, router } = await open(current, {
    [`GET ${O}`]: () => json(current),
    [`POST ${O}/rebuild`]: () => {
      current = second;
      return json(second);
    },
  });
  await user.click(screen.getByRole("radio", { name: "С нуля" }));
  await user.click(screen.getByRole("button", { name: "Пересобрать чат" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByText("Пересобрать чат с нуля?")).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Пересобрать" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/orchestras/7"));
  expect(calls.find((c) => c.url === `${O}/rebuild`)?.body).toEqual({ mode: "fresh", text: "" });
  const build = await screen.findByRole("combobox", { name: "Сборка" });
  await waitFor(() => expect(selectedValue(build)).toBe("2"));
  expect(build.textContent).toBe("Сборка 2 (последняя)");
});

test("рой: подтверждение с числом задач и исполнителей, переход на страницу оркестра", async () => {
  const user = userEvent.setup();
  const { calls, router } = await open(ready(), {
    [`POST ${O}/swarm`]: () => json(ready({ orchestra: orchestra({ status: "swarm" }), stage: "swarm" })),
  });
  await user.click(screen.getByRole("button", { name: "Запустить рой" }));
  const dialog = await screen.findByRole("alertdialog");
  await waitFor(() => expect(within(dialog).getByText(/Задач:/).textContent).toContain("Задач: 3"));
  expect(dialog.textContent).toContain("до 2 исполнителей");
  await user.click(within(dialog).getByRole("button", { name: "Запустить" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/orchestras/7"));
  expect(calls.find((c) => c.url === `${O}/swarm`)?.body).toEqual({});
});

test("рой: 409 — ошибки плана списком, окно остаётся", async () => {
  const user = userEvent.setup();
  const { router } = await open(ready(), {
    [`POST ${O}/swarm`]: () =>
      json(
        {
          error: "conflict",
          message: "План №5 утверждён не целиком: SPR-1-WEB-ADD_LOGIN: зависимость не найдена; SPR-1-SERVER-ADD_API: пустой scope",
        },
        409,
      ),
  });
  await user.click(screen.getByRole("button", { name: "Запустить рой" }));
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Запустить" }));
  const list = await within(dialog).findByRole("list");
  const items = within(list).getAllByRole("listitem").map((li) => li.textContent);
  expect(items).toEqual(["SPR-1-WEB-ADD_LOGIN: зависимость не найдена", "SPR-1-SERVER-ADD_API: пустой scope"]);
  expect(router.state.location.pathname).toBe(URL);
});

test("сравнение сборок: итоги и ТЗ двух сборок рядом", async () => {
  const user = userEvent.setup();
  const two = ready({
    build: orchestraBuild({ id: 12, number: 2, status: "summary", summary: "Итог второй сборки", spec: "ТЗ два", plan_id: 5 }),
    builds: [
      { number: 1, status: "rebuilt" },
      { number: 2, status: "summary" },
    ],
  });
  const first = ready({
    build: orchestraBuild({ id: 11, number: 1, status: "rebuilt", summary: "Итог первой сборки", spec: "ТЗ один" }),
    builds: two.builds,
  });
  await open(two, { [`GET ${O}?build=1`]: first });
  const compare = region("Сравнить сборки");
  const left = await within(compare).findByRole("region", { name: "Слева: сборка 1" });
  expect(await within(left).findByText("Итог первой сборки")).toBeTruthy();
  expect(within(left).getByText("ТЗ один")).toBeTruthy();
  const right = within(compare).getByRole("region", { name: "Справа: сборка 2" });
  expect(within(right).getByText("Итог второй сборки")).toBeTruthy();
  expect(within(right).getByText("ТЗ два")).toBeTruthy();

  await pickOption(user, within(right).getByLabelText("Справа"), "1");
  expect(await within(compare).findByRole("region", { name: "Справа: сборка 1" })).toBeTruthy();
  cleanup();

  await open(ready());
  expect(within(region("Сравнить сборки")).getByText("Сборка одна — сравнивать пока не с чем.")).toBeTruthy();
});

test("рой идёт (swarm): только просмотр, без кнопок и правок", async () => {
  await open(ready({ orchestra: orchestra({ status: "swarm", main_task_id: "SPR-1-SERVER-ADD_MAIN" }), stage: "swarm" }));
  expect(document.querySelector('[data-part="view-only"]')?.textContent).toContain("только для просмотра");
  expect(screen.queryByRole("button", { name: "Запустить рой" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Пересобрать чат" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Добавить роль" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Править роль/ })).toBeNull();
  expect(screen.queryByLabelText("Что поменять")).toBeNull();
  expect(within(region("ТЗ")).getByText("Вход по почте")).toBeTruthy();
});

test("сбой оркестра — только пересборка; загрузка и ошибка экрана", async () => {
  await open(ready({ orchestra: orchestra({ status: "failed" }), result: { state: "failed", plan_id: null, error: "lead упал" } }));
  expect(screen.getByRole("button", { name: "Пересобрать чат" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Запустить рой" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Добавить роль" })).toBeNull();
  expect(screen.getByText(/lead упал/)).toBeTruthy();
  cleanup();

  mockApi({ ...BASE, [`GET ${O}`]: () => json({ error: "boom", message: "boom" }, 500) });
  renderAt(URL);
  expect(await screen.findByText("Итог не загрузился")).toBeTruthy();
});

test("правила экрана: доступ по статусам, счёт задач, ошибки плана", () => {
  expect(summaryAccess(ready())).toMatchObject({ edit: true, rebuild: true, launch: true, note: null });
  expect(summaryAccess(ready({ result: { state: "running", plan_id: null, error: "" } }))).toMatchObject({
    edit: false,
    rebuild: false,
    launch: false,
  });
  expect(summaryAccess(ready({ result: { state: "none", plan_id: null, error: "" } }))).toMatchObject({
    edit: true,
    rebuild: true,
    launch: false,
  });
  expect(summaryAccess(ready({ orchestra: orchestra({ status: "failed" }) }))).toMatchObject({
    edit: false,
    rebuild: true,
    launch: false,
  });
  for (const status of ["running", "paused", "approved", "swarm", "done", "stopped"] as const) {
    const a = summaryAccess(ready({ orchestra: orchestra({ status }) }));
    expect([a.edit, a.rebuild, a.launch]).toEqual([false, false, false]);
    expect(a.note).toBeTruthy();
  }
  expect(swarmTaskCount(PLAN_TASKS)).toBe(3);
  expect(planErrors("Итог ещё не собран — запустить рой нельзя")).toEqual(["Итог ещё не собран — запустить рой нельзя"]);
  expect(planErrors("План №5 утверждён не целиком: A: x; B: y")).toEqual(["A: x", "B: y"]);
});
