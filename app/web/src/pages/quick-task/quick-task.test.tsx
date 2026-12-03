import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockApi, renderAt } from "../../test/helpers.tsx";
import { agent, plan, project } from "../../test/fixtures.ts";

vi.mock("../plans/detail/PlanPage.tsx", () => ({ PlanPage: () => <h2>стр:plan</h2> }));
vi.mock("../task-form/TaskFormPage.tsx", () => ({ TaskFormPage: () => <h2>стр:task-form</h2> }));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const ROLE = { id: 2, key: "techlead", title: "Техлид", rights: "lead", summary: "", instruction: "", builtin: true, position: 1 };
const MODEL = {
  id: 1,
  provider: "anthropic",
  model_id: "claude-fable-5-2",
  name: "Fable 5.2",
  connection: "cli",
  price_input: 3,
  price_output: 15,
  price_cache_read: 0.3,
  price_cache_write: 3.75,
};

function base(withLead = true) {
  return {
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1 })],
    "GET /api/projects/1": project({ id: 1 }),
    "GET /api/agents": withLead ? [agent({ id: 7, name: "lead-1", role: "lead", role_id: 2, model: "claude-fable-5-2" })] : [],
    "GET /api/roles": [ROLE],
    "GET /api/models": [MODEL],
  };
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("поле, подпись «Техлид · Fable», ссылка на подробную форму", async () => {
  mockApi(base());
  renderAt("/p/1/tasks/quick");
  expect(await screen.findByLabelText("Что нужно сделать?")).toBeTruthy();
  expect(await screen.findByText(/Перепишет: Техлид · Fable/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Подробная форма" }).getAttribute("href")).toBe("/p/1/tasks/new");
});

test("без техлида подписи «Перепишет» нет", async () => {
  mockApi(base(false));
  renderAt("/p/1/tasks/quick");
  await screen.findByLabelText("Что нужно сделать?");
  expect(screen.queryByText(/Перепишет/)).toBeNull();
});

test("пустой текст не отправляется", async () => {
  mockApi(base());
  renderAt("/p/1/tasks/quick");
  const btn = await screen.findByRole("button", { name: "Отправить техлиду" });
  expect((btn as HTMLButtonElement).disabled).toBe(true);
});

test("Ctrl+Enter отправляет текст и ведёт на страницу плана", async () => {
  const api = mockApi({
    ...base(),
    "POST /api/projects/1/plans/quick-task": () =>
      new Response(JSON.stringify(plan({ id: 8, kind: "task", status: "running" })), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
  });
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/tasks/quick");
  await user.type(await screen.findByLabelText("Что нужно сделать?"), "добавить сброс пароля");
  await user.keyboard("{Control>}{Enter}{/Control}");
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/plans/8"));
  const post = api.calls.filter((c) => c.method === "POST");
  expect(post).toHaveLength(1);
  expect(post[0]!.body).toEqual({ text: "добавить сброс пароля", parallel: 1 });
});

test("выбор пяти исполнителей уходит в запрос", async () => {
  const api = mockApi({ ...base(), "POST /api/projects/1/plans/quick-task": plan({ id: 8, kind: "task", status: "running" }) });
  const user = userEvent.setup();
  renderAt("/p/1/tasks/quick");
  await user.type(await screen.findByLabelText("Что нужно сделать?"), "Большая задача");
  await user.click(screen.getByRole("radio", { name: "5" }));
  await user.click(screen.getByRole("button", { name: "Отправить техлиду" }));
  await waitFor(() => expect(api.calls.find((c) => c.method === "POST")?.body).toEqual({ text: "Большая задача", parallel: 5 }));
});
