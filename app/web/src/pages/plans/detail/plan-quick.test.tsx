import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt } from "../../../test/helpers.tsx";
import { planApproveResult, planDetail, project, projectRoutingView, run, task } from "../../../test/fixtures.ts";

vi.mock("../../task/TaskPage.tsx", () => ({ TaskPage: () => <h2>стр:task</h2> }));
vi.mock("../../task-form/TaskFormPage.tsx", () => ({ TaskFormPage: () => <h2>стр:task-form</h2> }));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const PLAN = "/api/projects/1/plans/5";
const MAIN = "SPR-1-WEB-ADD_RESET";
const done = () => run({ id: 9, task_id: null, role: "lead", finished: "2026-11-20 10:05:00", status: "ok", exit_code: 0, seconds: 300 });

const main = task({ id: MAIN, title: "Сброс пароля", status: "draft", plan_id: 5, scope: ["app/web/src/login/**"], complexity: "normal" });
const sub = (id: string, title: string, complexity: "easy" | "hard") =>
  task({ id, title, status: "draft", plan_id: 5, parent_id: MAIN, complexity });

function quickPlan(over = {}) {
  return planDetail({
    kind: "task",
    goal: "сделать сброс пароля",
    summary: "Добавил критерии и разбил на две подзадачи",
    run: done(),
    tasks: [],
    issues: [],
    quick: {
      text: "сделать сброс пароля",
      main: { ...main, body: "## Цель\nПисьмо со ссылкой сброса\n\n## Критерии готовности\n- [ ] письмо уходит" },
      subtasks: [
        { ...sub("SPR-1-WEB-ADD_FORM", "Форма запроса", "easy"), body: "" },
        { ...sub("SPR-1-API-ADD_MAIL", "Письмо со ссылкой", "hard"), body: "" },
      ],
    },
    ...over,
  });
}

const base = (detail = quickPlan()) => ({
  "GET /api/health": HEALTH,
  "GET /api/projects": [project({ id: 1 })],
  "GET /api/projects/1/routing": projectRoutingView(),
  "GET /api/projects/1/runs/9/log": () => new Response("", { status: 200, headers: { "Content-Type": "text/plain" } }),
  [`GET ${PLAN}`]: detail,
});

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("готовая быстрая задача: «Вы написали», «Техлид предлагает», подзадачи, «Что изменено»", async () => {
  mockApi(base(quickPlan({ questions: "Нужна ли смена через SMS?" })));
  renderAt("/p/1/plans/5");
  const before = await waitFor(() => {
    const el = document.querySelector("[data-part=quick-before]") as HTMLElement | null;
    expect(el).toBeTruthy();
    return el!;
  });
  expect(within(before).getByText("Вы написали")).toBeTruthy();
  expect(within(before).getByText("сделать сброс пароля")).toBeTruthy();
  const after = document.querySelector("[data-part=quick-after]") as HTMLElement;
  expect(within(after).getByText("Техлид предлагает")).toBeTruthy();
  expect(within(after).getByText("Сброс пароля")).toBeTruthy();
  expect(within(after).getByText("Письмо со ссылкой сброса")).toBeTruthy();
  expect(within(after).getByText(/app\/web\/src\/login/)).toBeTruthy();
  const subs = Array.from(document.querySelectorAll("[data-subtask]")) as HTMLElement[];
  expect(subs).toHaveLength(2);
  expect(within(subs[0]!).getByText("Форма запроса")).toBeTruthy();
  expect(subs[1]!.querySelector("[data-complexity=hard]")).toBeTruthy();
  expect(screen.getByText("Что изменено")).toBeTruthy();
  expect(screen.getByText(/Добавил критерии/)).toBeTruthy();
  expect(screen.getByText("Нужна ли смена через SMS?")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Править" }).getAttribute("href")).toBe(`/p/1/tasks/${MAIN}/edit`);
  expect(screen.queryByText("Предложенные задачи")).toBeNull();
});

test("пока идёт — «Техлид переписывает задачу…»", async () => {
  mockApi(base(quickPlan({ status: "running", quick: undefined, summary: "" })));
  renderAt("/p/1/plans/5");
  expect(await screen.findByText("Техлид переписывает задачу…")).toBeTruthy();
});

test("«Одобрить»: POST approve и переход на главную задачу", async () => {
  const api = mockApi({
    ...base(),
    [`POST ${PLAN}/approve`]: () => json(planApproveResult({ published: [MAIN] })),
  });
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/plans/5");
  await user.click(await screen.findByRole("button", { name: "Одобрить" }));
  await waitFor(() => expect(router.state.location.pathname).toBe(`/p/1/tasks/${MAIN}`));
  expect(api.calls.some((c) => c.method === "POST" && c.url === `${PLAN}/approve`)).toBe(true);
});

test("«Отклонить»: подтверждение, POST discard, возврат к планам", async () => {
  const api = mockApi({
    ...base(),
    "GET /api/ideas": [],
    [`POST ${PLAN}/discard`]: () => json({ plan: planDetail({ status: "discarded" }), deleted: [MAIN] }),
  });
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/plans/5");
  await user.click(await screen.findByRole("button", { name: "Отклонить" }));
  const dlg = await screen.findByRole("alertdialog");
  await user.click(within(dlg).getByRole("button", { name: "Отклонить" }));
  await waitFor(() => expect(router.state.location.pathname + router.state.location.search).toBe("/p/1"));
  expect(api.calls.some((c) => c.method === "POST" && c.url === `${PLAN}/discard`)).toBe(true);
});
