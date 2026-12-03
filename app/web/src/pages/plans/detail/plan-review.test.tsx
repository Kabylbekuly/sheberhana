import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt } from "../../../test/helpers.tsx";
import { plan, planApproveResult, planDetail, project, projectRoutingView, run, task } from "../../../test/fixtures.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const PLAN = "/api/projects/1/plans/5";
const URL = "/p/1/plans/5";
const done = () => run({ id: 9, task_id: null, role: "lead", finished: "2026-11-20 10:05:00", status: "ok", exit_code: 0, seconds: 300 });
const base = (routing = projectRoutingView()) => ({
  "GET /api/health": HEALTH,
  "GET /api/projects": [project({ id: 1 })],
  "GET /api/projects/1/routing": routing,
  "GET /api/projects/1/runs/9/log": () => new Response("", { status: 200, headers: { "Content-Type": "text/plain" } }),
});
const A = "SPR-1-WEB-PART_A";
const B = "SPR-1-WEB-PART_B";

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function rows() {
  return screen.getAllByRole("row").slice(1);
}

test("строки в порядке ответа; модель по правилу, своя модель, нет правила", async () => {
  const routing = projectRoutingView();
  routing.effective.rules.hard = { rule: null, from: "none" };
  const detail = planDetail({
    run: done(),
    tasks: [
      task({ id: "SPR-1-WEB-Z", title: "Первая", status: "draft", complexity: "easy" }),
      task({ id: "SPR-1-WEB-A", title: "Вторая", status: "draft", model: "my-model", depends_on: ["SPR-1-WEB-Z"] }),
      task({ id: "SPR-1-WEB-M", title: "Третья", status: "draft", complexity: "hard" }),
      task({ id: "SPR-1-WEB-N", title: "Четвёртая", status: "draft" }),
    ],
    issues: [],
  });
  mockApi({ ...base(routing), [`GET ${PLAN}`]: detail });
  renderAt(URL);
  await screen.findByText("Предложенные задачи");
  await waitFor(() => expect(within(rows()[0]!).getByText("claude-haiku-5-5")).toBeTruthy());
  const r = rows();
  expect(r.map((x) => within(x).getAllByRole("cell")[0]!.textContent)).toEqual([
    "SPR-1-WEB-Z",
    "SPR-1-WEB-A",
    "SPR-1-WEB-M",
    "SPR-1-WEB-N",
  ]);
  expect(within(r[1]!).getByText("my-model")).toBeTruthy();
  expect(within(r[1]!).getByText("задана в задаче")).toBeTruthy();
  expect(within(r[2]!).getByText("по умолчанию")).toBeTruthy();
  expect(within(r[3]!).getByText("claude-sonnet-5-5")).toBeTruthy();
});

test("замечания двух уровней, пометка строки, «Править» только у черновиков", async () => {
  const detail = planDetail({
    run: done(),
    tasks: [
      task({ id: A, title: "Часть A", status: "draft" }),
      task({ id: B, title: "Часть B", status: "new", depends_on: [A] }),
    ],
    issues: [
      { kind: "scope_overlap", level: "warning", task_ids: [A, B], text: "Пересечение scope" },
      { kind: "no_criteria", level: "error", task_ids: [A], text: "Нет критериев готовности" },
    ],
  });
  mockApi({ ...base(), [`GET ${PLAN}`]: detail });
  renderAt(URL);
  await screen.findByText("Проверки плана");
  expect(screen.getByText("Ошибки (1)")).toBeTruthy();
  expect(screen.getByText("Предупреждения (1)")).toBeTruthy();
  expect(screen.getByText("Пересечение scope")).toBeTruthy();
  expect(screen.getByText("Нет критериев готовности")).toBeTruthy();
  const r = rows();
  expect(within(r[0]!).getByText("ошибка проверки")).toBeTruthy();
  expect(within(r[1]!).queryByText("ошибка проверки")).toBeNull();
  const edit = within(r[0]!).getByRole("link", { name: "Править" });
  expect(edit.getAttribute("href")).toBe(`/p/1/tasks/${A}/edit`);
  expect(within(r[1]!).queryByRole("link", { name: "Править" })).toBeNull();
});

test("нет замечаний — строка «замечаний нет»", async () => {
  mockApi({ ...base(), [`GET ${PLAN}`]: planDetail({ run: done(), issues: [] }) });
  renderAt(URL);
  expect(await screen.findByText("замечаний нет")).toBeTruthy();
});

test("утверждение: запрос после подтверждения, результат с оставшимися, ссылка на доску", async () => {
  let detail = planDetail({
    run: done(),
    issues: [{ kind: "no_scope", level: "error", task_ids: [B], text: "Нет scope" }],
  });
  const api = mockApi({
    ...base(),
    [`GET ${PLAN}`]: () => json(detail),
    [`POST ${PLAN}/approve`]: () => {
      detail = planDetail({ run: done(), status: "approved" });
      return json(planApproveResult({ published: [A], left: [{ id: B, text: "нет scope" }] }));
    },
  });
  renderAt(URL);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Утвердить всё" }));
  const dlg = await screen.findByRole("alertdialog");
  expect(within(dlg).getByText(/станет задач: 1/)).toBeTruthy();
  expect(within(dlg).getByText(/черновиками из-за ошибок: 1/)).toBeTruthy();
  expect(api.calls.some((c) => c.url.endsWith("/approve"))).toBe(false);
  await user.click(within(dlg).getByRole("button", { name: "Утвердить всё" }));
  expect(await screen.findByText("Опубликовано 1")).toBeTruthy();
  expect(screen.getByText(/нет scope/)).toBeTruthy();
  expect(api.calls.some((c) => c.method === "POST" && c.url === `${PLAN}/approve`)).toBe(true);
  const links = await screen.findAllByRole("link", { name: "Открыть доску" });
  expect(links[0]!.getAttribute("href")).toBe("/p/1");
  expect(screen.queryByRole("button", { name: "Утвердить всё" })).toBeNull();
});

test("после утверждения план остался ready — кнопка утверждения доступна", async () => {
  mockApi({
    ...base(),
    [`GET ${PLAN}`]: planDetail({ run: done() }),
    [`POST ${PLAN}/approve`]: planApproveResult({ plan: plan({ status: "ready" }), published: [A], left: [{ id: B, text: "ошибка" }] }),
  });
  renderAt(URL);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Утвердить всё" }));
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Утвердить всё" }));
  expect(await screen.findByText("Опубликовано 1")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Открыть доску" })).toBeNull();
  expect(screen.getByRole("button", { name: "Утвердить всё" })).toBeTruthy();
});

test("отклонение: запрос после подтверждения и переход к списку планов", async () => {
  const api = mockApi({
    ...base(),
    [`GET ${PLAN}`]: planDetail({ run: done() }),
    [`POST ${PLAN}/discard`]: { plan: plan({ status: "discarded" }), deleted: [A, B] },
    "GET /api/ideas": [],
  });
  const { router } = renderAt(URL);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Отклонить план" }));
  const dlg = await screen.findByRole("alertdialog");
  expect(within(dlg).getByText(/будут удалены/)).toBeTruthy();
  expect(api.calls.some((c) => c.url.endsWith("/discard"))).toBe(false);
  await user.click(within(dlg).getByRole("button", { name: "Отклонить план" }));
  await waitFor(() => expect(router.state.location.pathname + router.state.location.search).toBe("/p/1"));
  expect(api.calls.some((c) => c.method === "POST" && c.url === `${PLAN}/discard`)).toBe(true);
});

test("approved: таблица для чтения, кнопок действий нет, есть ссылка на доску", async () => {
  mockApi({
    ...base(),
    [`GET ${PLAN}`]: planDetail({
      status: "approved",
      run: done(),
      tasks: [task({ id: A, title: "Часть A", status: "new", plan_id: 5 })],
      issues: [],
    }),
  });
  renderAt(URL);
  await screen.findByText("Предложенные задачи");
  expect(screen.queryByRole("button", { name: "Утвердить всё" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Отклонить план" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Править" })).toBeNull();
  expect(screen.getByRole("link", { name: "Открыть доску" }).getAttribute("href")).toBe("/p/1");
});

test("ошибка 409 видна в диалоге, диалог не закрывается", async () => {
  mockApi({
    ...base(),
    [`GET ${PLAN}`]: planDetail({ run: done() }),
    [`POST ${PLAN}/approve`]: () => json({ error: "conflict", message: "план уже утверждён" }, 409),
  });
  renderAt(URL);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Утвердить всё" }));
  const dlg = await screen.findByRole("alertdialog");
  await user.click(within(dlg).getByRole("button", { name: "Утвердить всё" }));
  expect(await within(dlg).findByText(/план уже утверждён/)).toBeTruthy();
  expect(screen.getByRole("alertdialog")).toBeTruthy();
});
