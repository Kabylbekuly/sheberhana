import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OrchestraDetail } from "@sheberhana/shared";
import { qk } from "../../../../api.ts";
import { FakeSocket, json, mockApi, renderAt } from "../../../../test/helpers.tsx";
import {
  orchestra,
  orchestraBuild,
  orchestraDetail,
  kbTree,
  orchestraMessage,
  planDetail,
  project,
  task,
} from "../../../../test/fixtures.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const BASE = {
  "GET /api/health": HEALTH,
  "GET /api/projects": [project({ id: 1, name: "alpha" })],
  "GET /api/projects/1": project({ id: 1, name: "alpha" }),
  "GET /api/projects/1/kb": kbTree({ pages: [] }),
  "GET /api/projects/1/tasks": [],
  "GET /api/agents": [],
};
const URL = "/p/1/orchestras/7";
const O = "/api/orchestras/7";

beforeEach(() => {
  FakeSocket.reset();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(detail: OrchestraDetail, extra: Record<string, unknown> = {}, url = URL) {
  const api = mockApi({ ...BASE, [`GET ${O}`]: detail, ...extra });
  const r = renderAt(url);
  await screen.findByRole("heading", { level: 2, name: "Итог" });
  const col = () => screen.getByRole("region", { name: "Итог" });
  return { ...api, ...r, col };
}

const section = (root: HTMLElement, name: string) => within(root).getByRole("region", { name: new RegExp(`^${name}`) });

const CHAT = [
  orchestraMessage({ id: 40, kind: "decision", text: "Вход по почте и паролю", author: "analyst" }),
  orchestraMessage({ id: 41, kind: "task", text: "Сделать API входа", to: ["backend"], author: "analyst" }),
  orchestraMessage({ id: 42, kind: "question", text: "Нужен ли SSO?", to: ["owner"], author: "backend" }),
];

test("чат идёт: три списка со счётчиками, пустые — подписью", async () => {
  const { col } = await open(orchestraDetail({ messages: [...orchestraDetail().messages, ...CHAT] }));
  const root = col();
  const dec = section(root, "Решения");
  expect(within(dec).getByText("Вход по почте и паролю")).toBeTruthy();
  expect(dec.querySelector('[data-part="count"]')?.textContent).toBe("1");
  const asg = section(root, "Кто что делает");
  expect(asg.textContent).toContain("Бэкенд-разработчик:");
  expect(asg.textContent).toContain("Сделать API входа");
  const qs = section(root, "Открытые вопросы");
  expect(qs.textContent).toContain("владельцу:");
  expect(qs.textContent).toContain("Нужен ли SSO?");
  cleanup();

  const empty = await open(orchestraDetail());
  expect(within(empty.col()).getByText("Решений пока нет.")).toBeTruthy();
  expect(within(empty.col()).getByText("Поручений пока нет.")).toBeTruthy();
  expect(within(empty.col()).getByText("Открытых вопросов нет.")).toBeTruthy();
});

test("новое решение появляется без перезагрузки страницы", async () => {
  const { col, client } = await open(orchestraDetail());
  expect(within(col()).getByText("Решений пока нет.")).toBeTruthy();
  act(() => {
    client.setQueryData<OrchestraDetail>(qk.orchestra(7), (old) =>
      old ? { ...old, messages: [...old.messages, CHAT[0]!] } : old,
    );
  });
  expect(await within(col()).findByText("Вход по почте и паролю")).toBeTruthy();
});

test("итог собирается: «собираю итог…» и списки", async () => {
  const { col } = await open(
    orchestraDetail({
      orchestra: orchestra({ status: "summary" }),
      stage: "summary",
      messages: CHAT,
      result: { state: "running", plan_id: null, error: "" },
    }),
  );
  expect(col().querySelector('[data-part="result-running"]')?.textContent).toContain("собираю итог…");
  expect(within(col()).getByText("Вход по почте и паролю")).toBeTruthy();
});

test("сбой итога: причина и «Повторить» шлёт запрос", async () => {
  const failed = orchestraDetail({
    orchestra: orchestra({ status: "summary" }),
    stage: "summary",
    result: { state: "failed", plan_id: null, error: "lead не ответил" },
  });
  let current = failed;
  const { col, calls } = await open(failed, {
    [`GET ${O}`]: () => json(current),
    [`POST ${O}/result`]: () => {
      current = { ...failed, result: { state: "running", plan_id: null, error: "" } };
      return json(current);
    },
  });
  expect(within(col()).getByText("lead не ответил")).toBeTruthy();
  await userEvent.setup().click(within(col()).getByRole("button", { name: "Повторить" }));
  await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url === `${O}/result`)).toBe(true));
  expect(calls.find((c) => c.url === `${O}/result`)?.body).toEqual({});
  await waitFor(() => expect(col().querySelector('[data-part="result-running"]')).toBeTruthy());
  expect(within(col()).queryByText("lead не ответил")).toBeNull();
});

test("сбой на старой сборке — без «Повторить»", async () => {
  const { col } = await open(
    orchestraDetail({
      build: orchestraBuild({ number: 1 }),
      builds: [
        { number: 1, status: "rebuilt" },
        { number: 2, status: "running" },
      ],
      result: { state: "failed", plan_id: null, error: "сломалось" },
    }),
    {},
    `${URL}?build=1`,
  );
  expect(within(col()).getByText("сломалось")).toBeTruthy();
  expect(within(col()).queryByRole("button", { name: "Повторить" })).toBeNull();
});

const PLAN_TASKS = [
  task({ id: "SPR-1-SERVER-ADD_MAIN", title: "Главная", scope: ["app/server/**"], plan_id: 5 }),
  task({
    id: "SPR-1-SERVER-ADD_API",
    title: "API входа",
    scope: ["app/server/src/auth.ts"],
    parent_id: "SPR-1-SERVER-ADD_MAIN",
    complexity: "normal",
    estimate_min: 15,
    plan_id: 5,
  }),
  task({
    id: "SPR-1-WEB-ADD_LOGIN",
    title: "Форма входа",
    scope: ["app/web/src/login.tsx"],
    parent_id: "SPR-1-SERVER-ADD_MAIN",
    plan_id: 5,
  }),
  task({
    id: "SPR-1-SERVER-ADD_MAIN_ASSEMBLE",
    title: "Сборка",
    scope: ["app/**"],
    parent_id: "SPR-1-SERVER-ADD_MAIN",
    plan_id: 5,
  }),
];

const ready = (over: Partial<OrchestraDetail> = {}) =>
  orchestraDetail({
    orchestra: orchestra({ status: "summary", main_task_id: "SPR-1-SERVER-ADD_MAIN" }),
    build: orchestraBuild({ status: "summary", spec: "# ТЗ\n\nВход по почте", contract: "POST /api/login", plan_id: 5 }),
    stage: "summary",
    messages: CHAT,
    result: { state: "ready", plan_id: 5, error: "" },
    ...over,
  });

test("итог готов: вкладки ТЗ, Контракт, Задачи (бэкенд · фронтенд · сборка), ссылки", async () => {
  const user = userEvent.setup();
  const { col } = await open(ready(), { "GET /api/projects/1/plans/5": planDetail({ tasks: PLAN_TASKS }) });
  const root = col();
  expect(within(root).queryByText("Решения")).toBeNull();
  expect(within(root).getByRole("link", { name: "Экран итога" }).getAttribute("href")).toBe("/p/1/orchestras/7/summary");
  expect(within(root).getByRole("link", { name: "План задач" }).getAttribute("href")).toBe("/p/1/plans/5");

  expect(within(root).getByRole("tab", { name: "ТЗ" }).getAttribute("aria-selected")).toBe("true");
  expect(within(root).getByText("Вход по почте")).toBeTruthy();

  await user.click(within(root).getByRole("tab", { name: "Контракт" }));
  expect(await within(root).findByText("POST /api/login")).toBeTruthy();

  await user.click(within(root).getByRole("tab", { name: "Задачи" }));
  const backend = await within(root).findByRole("region", { name: /^Бэкенд/ });
  expect(within(backend).getByText("API входа")).toBeTruthy();
  expect(within(backend).getByRole("link", { name: "SPR-1-SERVER-ADD_API" }).getAttribute("href")).toBe(
    "/p/1/tasks/SPR-1-SERVER-ADD_API",
  );
  expect(within(backend).getByText("оценка 15 мин")).toBeTruthy();
  expect(backend.querySelector('[data-complexity="normal"]')).toBeTruthy();
  const frontend = within(root).getByRole("region", { name: /^Фронтенд/ });
  expect(within(frontend).getByText("Форма входа")).toBeTruthy();
  const assemble = within(root).getByRole("region", { name: /^Сборка/ });
  expect(within(assemble).getByText("Главная")).toBeTruthy();
  expect(within(assemble).getByRole("link", { name: "SPR-1-SERVER-ADD_MAIN_ASSEMBLE" })).toBeTruthy();
});

test("итог готов: задачи не загрузились — ошибка с повтором", async () => {
  const { col } = await open(ready(), {
    "GET /api/projects/1/plans/5": () => json({ error: "boom" }, 500),
  });
  await userEvent.setup().click(within(col()).getByRole("tab", { name: "Задачи" }));
  expect(await within(col()).findByText("Задачи не загрузились")).toBeTruthy();
});

test("после роя (done) отчёт — первым разделом", async () => {
  const { col } = await open(
    ready({
      orchestra: orchestra({ status: "done", report: "Рой закончил: 3 задачи влиты", main_task_id: "SPR-1-SERVER-ADD_MAIN" }),
      stage: "report",
    }),
    { "GET /api/projects/1/plans/5": planDetail({ tasks: PLAN_TASKS }) },
  );
  const root = col();
  const report = within(root).getByRole("region", { name: "Отчёт" });
  expect(within(report).getByText("Рой закончил: 3 задачи влиты")).toBeTruthy();
  const firstSection = root.querySelector("h2 ~ *");
  expect(firstSection?.getAttribute("data-part")).toBe("report");
  expect(within(root).getByRole("tab", { name: "ТЗ" })).toBeTruthy();
  cleanup();

  // не done — отчёта нет, даже если текст есть
  const other = await open(ready({ orchestra: orchestra({ status: "swarm", report: "черновик" }) }));
  expect(within(other.col()).queryByRole("region", { name: "Отчёт" })).toBeNull();
});

test("SOP-черновик и кворум ролей в правой колонке: пустое состояние, заполнение и живое обновление", async () => {
  const { col, client } = await open(
    orchestraDetail({
      build: orchestraBuild({
        sop_draft: {
          revision: 2,
          spec: ["Вход по почте и одноразовому коду"],
          contract: ["POST /api/auth/code"],
          tasks: [],
        },
      }),
      messages: [
        orchestraMessage({ id: 40, author: "analyst", text: "ACK", round: 1 }),
      ],
    }),
  );
  const root = col();

  const quorum = section(root, "Кворум");
  expect(quorum.querySelector('[data-part="quorum-count"]')?.textContent).toBe("1/1");
  expect(within(quorum).getByText("Аналитик")).toBeTruthy();
  expect(within(quorum).getByText("Согласен (ACK)")).toBeTruthy();

  const sop = section(root, "SOP-черновик");
  expect(sop.querySelector('[data-part="sop-revision"]')?.textContent).toBe("v2");
  expect(within(section(sop, "ТЗ")).getByText("Вход по почте и одноразовому коду")).toBeTruthy();
  expect(within(section(sop, "Контракт")).getByText("POST /api/auth/code")).toBeTruthy();
  expect(within(section(sop, "Задачи")).getByText("Задач пока нет.")).toBeTruthy();

  // новая правка (OBJECTION) в раунде 2 обновляет черновик и статус кворума без перезагрузки
  act(() => {
    client.setQueryData<OrchestraDetail>(qk.orchestra(7), (old) =>
      old
        ? {
            ...old,
            build: {
              ...old.build,
              sop_draft: {
                revision: 3,
                spec: ["Вход по почте и одноразовому коду"],
                contract: ["POST /api/auth/code", "POST /api/auth/verify"],
                tasks: ["backend: реализовать auth API"],
              },
            },
            messages: [
              ...old.messages,
              orchestraMessage({
                id: 41,
                author: "analyst",
                text: "OBJECTION: contract: Добавить POST /api/auth/verify",
                round: 2,
              }),
            ],
          }
        : old,
    );
  });

  expect(await within(sop).findByText("v3")).toBeTruthy();
  expect(within(section(sop, "Задачи")).getByText("backend: реализовать auth API")).toBeTruthy();
  expect(within(quorum).getByText("Возражение")).toBeTruthy();
  expect(within(quorum).getByText(/Контракт: Добавить POST \/api\/auth\/verify/)).toBeTruthy();
  expect(quorum.querySelector('[data-part="quorum-count"]')?.textContent).toBe("0/1");
  cleanup();

  // без sop_draft — пустое состояние черновика и кворум «Ожидает»
  const empty = await open(orchestraDetail({ messages: [] }));
  expect(within(empty.col()).getByText("Черновик контракта появится после начала обсуждения.")).toBeTruthy();
  expect(within(section(empty.col(), "Кворум")).getByText("Ожидает")).toBeTruthy();
});
