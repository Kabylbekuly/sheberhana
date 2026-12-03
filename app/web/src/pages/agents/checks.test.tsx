import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";
import { mockApi, renderAt } from "../../test/helpers.tsx";
import { project } from "../../test/fixtures.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test.each([0, 2])("очередь проверок из API: %s", async (running) => {
  mockApi({
    "GET /api/projects": [project()], "GET /api/projects/1": project(),
    "GET /api/projects/1/runners": [], "GET /api/projects/1/tasks": [],
    "GET /api/checks": { running, waiting: running, full: { running, waiting: running, limit: 2 }, fast: { running: 0, waiting: 0, limit: 5 } },
  });
  renderAt("/p/1/agents");
  expect(await screen.findByText(`Идёт: ${running} · ждёт: ${running}`)).toBeTruthy();
  if (!running) expect(screen.getByText("Очередь пуста")).toBeTruthy();
});
