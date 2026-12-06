import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { AuditEntry } from "@sheberhana/shared";
import { json, mockApi, newClient } from "../../test/helpers.tsx";
import { project } from "../../test/fixtures.ts";
import { AuditPage, actorLabel, targetUrl } from "./AuditPage.tsx";
import { optionLabels, pickOption } from "../../test/select.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const H = "b".repeat(64);
const entry = (over: Partial<AuditEntry> = {}): AuditEntry => ({
  id: 1,
  at: "2026-11-30 10:00:00",
  actor: "owner",
  action: "task.create",
  target: "SPR-1-WEB-X",
  project_id: 1,
  details: {},
  prev_hash: H,
  hash: H,
  ...over,
});

function mount() {
  render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter initialEntries={["/audit"]}>
        <AuditPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

const PROJECTS = [project({ id: 1, name: "alpha" }), project({ id: 2, name: "beta" })];

test("лента: когда, кто, действие, цель со ссылкой; цепочка цела", async () => {
  mockApi({
    "GET /api/projects": PROJECTS,
    "GET /api/audit/verify": { ok: true, checked: 12 },
    "GET /api/audit": {
      items: [entry({ id: 2, actor: "mcp", action: "plan.approve", target: "plan:4" }), entry({ actor: "agent:auto-1" })],
      next_before: null,
    },
  });
  mount();
  const list = await screen.findByRole("list", { name: "Записи журнала" });
  const rows = within(list).getAllByRole("listitem");
  expect(rows[0]!.textContent).toContain("Внешний ИИ");
  expect(rows[0]!.textContent).toContain("plan.approve");
  expect(within(rows[0]!).getByRole("link", { name: "plan:4" }).getAttribute("href")).toBe("/p/1/plans/4");
  expect(rows[1]!.textContent).toContain("auto-1");
  expect(within(rows[1]!).getByRole("link", { name: "SPR-1-WEB-X" }).getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-X");
  expect(rows[1]!.textContent).toContain("alpha");
  expect((await screen.findByText(/Цепочка цела/)).textContent).toContain("12");
  expect(screen.queryByRole("button", { name: "Показать ещё" })).toBeNull();
});

test("предупреждение о разрыве цепочки с номером записи", async () => {
  mockApi({
    "GET /api/projects": PROJECTS,
    "GET /api/audit/verify": { ok: false, checked: 5, broken_at: 3 },
    "GET /api/audit": { items: [], next_before: null },
  });
  mount();
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Цепочка нарушена на записи №3");
  expect(screen.queryByText(/Цепочка цела/)).toBeNull();
  expect(await screen.findByText("Журнал пуст")).toBeTruthy();
});

test("фильтр по проекту и исполнителю уходит в запрос; подгрузка курсором", async () => {
  const { calls } = mockApi({
    "GET /api/projects": PROJECTS,
    "GET /api/audit/verify": { ok: true, checked: 3 },
    "GET /api/audit": { items: [entry({ id: 9, actor: "agent:auto-2" })], next_before: 9 },
    "GET /api/audit?before=9": { items: [entry({ id: 4, target: "старое" })], next_before: null },
    "GET /api/audit?project=2": { items: [entry({ id: 8, project_id: 2, target: "project:2" })], next_before: null },
    "GET /api/audit?project=2&actor=mcp": { items: [], next_before: null },
  });
  const user = mount();
  await screen.findByRole("list", { name: "Записи журнала" });
  await user.click(screen.getByRole("button", { name: "Показать ещё" }));
  expect(await screen.findByText("старое")).toBeTruthy();
  expect(screen.getAllByRole("listitem")).toHaveLength(2);

  await pickOption(user, screen.getByLabelText("Проект"), "2");
  expect(await screen.findByRole("link", { name: "project:2" })).toBeTruthy();
  // исполнитель из прошлой ленты остался в выборе
  expect(await optionLabels(user, screen.getByLabelText("Кто"))).toContain("auto-2");
  await pickOption(user, screen.getByLabelText("Кто"), "mcp");
  expect(await screen.findByText("Под фильтр ничего не подошло")).toBeTruthy();
  const urls = calls.filter((c) => c.url.startsWith("/api/audit") && !c.url.startsWith("/api/audit/verify")).map((c) => c.url);
  expect(urls).toEqual(["/api/audit", "/api/audit?before=9", "/api/audit?project=2", "/api/audit?project=2&actor=mcp"]);

  await user.click(screen.getByRole("button", { name: "Сбросить" }));
  await waitFor(() => expect(screen.getAllByRole("listitem").length).toBeGreaterThan(0));
});

test("ошибка загрузки журнала", async () => {
  mockApi({
    "GET /api/projects": PROJECTS,
    "GET /api/audit/verify": { ok: true, checked: 0 },
    "GET /api/audit": () => json({ error: "internal", message: "нет базы" }, 500),
  });
  mount();
  expect(await screen.findByText("Не удалось загрузить журнал")).toBeTruthy();
});

test("actorLabel и targetUrl", () => {
  expect(actorLabel("owner")).toBe("Владелец");
  expect(actorLabel("system")).toBe("Сервис");
  expect(actorLabel("automation:3")).toBe("Автоматизация 3");
  expect(targetUrl("project:5", null)).toBe("/p/5");
  expect(targetUrl("kb:7", 2)).toBe("/p/2/kb/7");
  expect(targetUrl("orchestra:1", 2)).toBe("/p/2/orchestras/1");
  expect(targetUrl("SPR-3-API-FIX/log.txt", 2)).toBe("/p/2/tasks/SPR-3-API-FIX");
  expect(targetUrl("plan:4", null)).toBeNull();
  expect(targetUrl("/api/launch/settings", null)).toBeNull();
  expect(targetUrl("telegram", 1)).toBeNull();
});
