import { afterEach, beforeEach, expect, test } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { FakeSocket, json, mockApi, renderAt } from "../../test/helpers.tsx";
import { project, run } from "../../test/fixtures.ts";

beforeEach(() => FakeSocket.reset());
afterEach(() => cleanup());

const MB = 2 ** 20;
const cons = (over: Record<string, unknown>) => ({
  kind: "runner", key: "k", project_id: 1, runner: "dev-1", run_id: 7, task_id: "SPR-1-WEB-A", name: "claude", pid: 10, bytes: 300 * MB,
  metric: "footprint", sampled_at: null, partial: false, ...over,
});
const memory = (consumers: unknown[]) => ({
  state: "fresh", sampled_at: new Date().toISOString(), metric: "footprint", partial: false,
  totals: { runners: null, checks: null, external: null }, consumers,
});

function api(mem: () => Response, runs: unknown[]) {
  return mockApi({
    "GET /api/health": { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } },
    "GET /api/projects": [project()],
    "GET /api/projects/1": project(),
    "GET /api/projects/1/tasks": [],
    "GET /api/projects/1/runners": [{ project_id: 1, name: "dev-1", task_id: "SPR-1-WEB-A", alive: true, idle: false }],
    "GET /api/projects/1/runs": runs,
    "GET /api/engines": [],
    "GET /api/agents": [],
    "GET /api/engines/process-memory": mem,
    "GET /api/checks": { running: 0, waiting: 0, full: { running: 0, waiting: 0, limit: 2 }, fast: { running: 0, waiting: 0, limit: 5 } },
  });
}
const current = [{ run: run({ id: 7, task_id: "SPR-1-WEB-A", agent: "dev-1" }), usage: null }];

test("на живой карточке видна память запуска и проверки отдельно", async () => {
  api(() => json(memory([cons({}), cons({ kind: "check", key: "c", bytes: 40 * MB }), cons({ project_id: 2, bytes: 7 * MB })])), current);
  renderAt("/p/1/agents");
  expect((await screen.findByTestId("runner-memory")).textContent).toContain("300 МБ");
  expect(screen.getByTestId("check-memory").textContent).toContain("40 МБ");
});

test("память прошлого запуска не показана", async () => {
  api(() => json(memory([cons({ run_id: 6 })])), current);
  renderAt("/p/1/agents");
  await screen.findByRole("button", { name: "Лог dev-1" });
  await waitFor(() => expect(screen.queryByTestId("runner-memory")).toBeNull());
});

test("ошибка API памяти не ломает карточку", async () => {
  api(() => new Response("x", { status: 500 }), current);
  renderAt("/p/1/agents");
  expect(await screen.findByRole("button", { name: "Лог dev-1" })).toBeTruthy();
  expect(screen.queryByTestId("runner-memory")).toBeNull();
});
