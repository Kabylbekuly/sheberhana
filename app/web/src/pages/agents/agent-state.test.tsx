import { afterEach, beforeEach, expect, test } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { connectEvents } from "../../events.ts";
import { FakeSocket, json, mockApi, newClient, renderAt } from "../../test/helpers.tsx";
import { project } from "../../test/fixtures.ts";

beforeEach(() => FakeSocket.reset());
afterEach(() => cleanup());

const snap = (state: string) => ({ state, source: "hook", run_id: 7, updated_at: "2026-12-10 15:00:00" });

const runner = (over: Record<string, unknown> = {}) => ({
  project_id: 1,
  name: "dev-1",
  task_id: "SPR-1-WEB-A",
  alive: true,
  idle: false,
  ...over,
});

function api(list: () => unknown[]) {
  return mockApi({
    "GET /api/health": { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } },
    "GET /api/projects": [project()],
    "GET /api/projects/1": project(),
    "GET /api/projects/1/tasks": [],
    "GET /api/projects/1/runners": () => json(list()),
    "GET /api/projects/1/runs": [],
    "GET /api/engines": [],
    "GET /api/agents": [],
    "GET /api/checks": { running: 0, waiting: 0, full: { running: 0, waiting: 0, limit: 2 }, fast: { running: 0, waiting: 0, limit: 5 } },
  });
}

const card = async (name: string) => {
  const stop = await screen.findByRole("button", { name: `Лог ${name}` });
  return stop.closest("[data-slot=runner-card]") as HTMLElement;
};

test.each([
  ["working", "Работает"],
  ["permission", "Ждёт разрешения"],
  ["question", "Задал вопрос"],
  ["finished", "Закончил ход"],
])("состояние %s показано текстом «%s»", async (state, label) => {
  api(() => [runner({ agent_state: snap(state) })]);
  renderAt("/p/1/agents");
  const c = await card("dev-1");
  const badge = c.querySelector("[data-slot=agent-state]") as HTMLElement;
  expect(badge.getAttribute("data-state")).toBe(state);
  expect(badge.textContent).toContain(label);
  expect(within(c).queryByText("Состояние агента неизвестно")).toBeNull();
});

test("вопрос отличается от разрешения, а конец хода не назван закрытием задачи", async () => {
  api(() => [
    runner({ name: "dev-1", agent_state: snap("question") }),
    runner({ name: "dev-2", task_id: "SPR-1-WEB-B", agent_state: snap("permission") }),
    runner({ name: "dev-3", task_id: "SPR-1-WEB-C", agent_state: snap("finished") }),
  ]);
  renderAt("/p/1/agents");
  await card("dev-1");
  expect(screen.getByText("Задал вопрос")).toBeTruthy();
  expect(screen.getByText("Ждёт разрешения")).toBeTruthy();
  expect(screen.queryByText(/закрыт|готов|выполнен/i)).toBeNull();
});

test("старый payload без agent_state у занятого — «неизвестно», не «Работает»", async () => {
  api(() => [runner(), runner({ name: "dev-2", task_id: "SPR-1-WEB-B", agent_state: null })]);
  renderAt("/p/1/agents");
  await card("dev-1");
  expect(screen.getAllByText("Состояние агента неизвестно")).toHaveLength(2);
  expect(screen.queryByText("Работает")).toBeNull();
});

test("свободный и остановленный исполнитель: прежние подписи, без состояния агента", async () => {
  api(() => [
    runner({ name: "dev-1", task_id: null, idle: true, agent_state: snap("working") }),
    runner({ name: "dev-2", alive: false, task_id: null, agent_state: snap("working") }),
  ]);
  renderAt("/p/1/agents");
  await card("dev-1");
  expect(screen.getByText("ждёт задачу")).toBeTruthy();
  expect(screen.getByText("остановлен")).toBeTruthy();
  expect(document.querySelector("[data-slot=agent-state]")).toBeNull();
});

test("смена состояния приходит событием runner.state без перезагрузки", async () => {
  let list = [runner({ agent_state: snap("working") })];
  api(() => list);
  const client = newClient();
  renderAt("/p/1/agents", { client });
  const close = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  FakeSocket.last().open();
  const c = await card("dev-1");
  expect(c.querySelector("[data-slot=agent-state]")?.getAttribute("data-state")).toBe("working");

  list = [runner({ agent_state: snap("permission") })];
  FakeSocket.last().emit({ type: "runner.state", ...list[0] });
  await waitFor(() => expect(c.querySelector("[data-slot=agent-state]")?.getAttribute("data-state")).toBe("permission"));

  list = [runner()];
  FakeSocket.last().emit({ type: "runner.state", ...list[0] });
  await waitFor(() => expect(c.querySelector("[data-slot=agent-state]")?.getAttribute("data-state")).toBe("unknown"));
  close();
});
