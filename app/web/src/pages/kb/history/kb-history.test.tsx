import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockApi, renderAt } from "../../../test/helpers.tsx";
import { kbPage, kbTree, kbVersion, project } from "../../../test/fixtures.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/projects/1/kb": kbTree(),
    "GET /api/projects/1/kb/pages/3": kbPage({ id: 3, version: 2 }),
    "GET /api/projects/1/kb/pages/3/versions": [
      kbVersion({ version: 1, note: "начало" }),
      kbVersion({ version: 2, author: "dev-1", author_kind: "agent", body: "Вторая", note: "" }),
    ],
    "GET /api/projects/1/kb/pages/3/versions/1": kbVersion({ version: 1, body: "Первая версия." }),
    "GET /api/projects/1/kb/pages/3/versions/2": kbVersion({ version: 2, body: "Вторая версия." }),
    ...extra,
  });
}

test("версии новые сначала, текущая помечена и без кнопки возврата", async () => {
  api();
  renderAt("/p/1/kb/3/history");
  const list = await screen.findByRole("list", { name: "Версии" });
  const items = within(list).getAllByRole("listitem");
  expect(items.map((i) => i.getAttribute("data-version"))).toEqual(["2", "1"]);
  expect(items[0]!.textContent).toContain("текущая");
  expect(items[0]!.textContent).toContain("агент");
  expect(items[1]!.textContent).toContain("владелец");
  expect(items[1]!.textContent).toContain("начало");
  expect(await screen.findByText("Вторая версия.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Вернуть эту версию" })).toBeNull();
});

test("«Вернуть эту версию» после подтверждения шлёт revert", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "POST /api/projects/1/kb/pages/3/versions/1/revert": kbPage({ id: 3, version: 3 }),
  });
  const { router } = renderAt("/p/1/kb/3/history");
  await user.click(await screen.findByRole("button", { name: /версия 1/ }));
  expect(await screen.findByText("Первая версия.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Вернуть эту версию" }));
  expect(calls.some((c) => c.method === "POST")).toBe(false);
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Вернуть" }));
  await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url === "/api/projects/1/kb/pages/3/versions/1/revert")).toBe(true));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/kb/3"));
});
