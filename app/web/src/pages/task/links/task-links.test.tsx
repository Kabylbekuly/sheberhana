import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import { mockApi, renderAt } from "../../../test/helpers.tsx";
import { project, task } from "../../../test/fixtures.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

test("карточка задачи: описание со ссылками и блок «Связи»", async () => {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1/tasks/SPR-1-WEB-A": { ...task({ id: "SPR-1-WEB-A" }), body: "См. [[Решения]] и [[Нету]].", events: [] },
    "GET /api/projects/1/tasks": [],
    "GET /api/projects/1/kb": { pages: [], blank: false, open_questions: 0 },
    "GET /api/agents": [],
    "GET /api/projects/1/tasks/SPR-1-WEB-A/links": {
      links: [{ kind: "page", target: "Решения", label: null, to_id: "5", title: "Решения", status: null, subtitle: null }],
      backlinks: [{ from_kind: "task", from_id: "SPR-2-WEB-B", title: "Вторая", status: "work", context: "после [[SPR-1-WEB-A]]" }],
    },
  });
  renderAt("/p/1/tasks/SPR-1-WEB-A");
  const links = await screen.findByRole("region", { name: "Связи" });
  const back = await within(links).findByRole("link", { name: "Вторая" });
  expect(back.getAttribute("href")).toBe("/p/1/tasks/SPR-2-WEB-B");
  expect(links.querySelector("mark")?.textContent).toBe("[[SPR-1-WEB-A]]");
  const empty = await screen.findByRole("link", { name: "Нету" });
  expect(empty.getAttribute("data-missing")).toBe("1");
});
