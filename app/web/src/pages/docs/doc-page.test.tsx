import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DocEntry, WorkDoc } from "@sheberhana/shared";
import { json, mockApi, renderAt, sent } from "../../test/helpers.tsx";
import { kbPage, project } from "../../test/fixtures.ts";

const T0 = "2026-12-02 10:00:00";
const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

const DOC: WorkDoc = {
  id: 5,
  project_id: 1,
  title: "План релиза",
  body: "Текст",
  version: 2,
  updated: T0,
  updated_by: "owner",
  updated_by_name: "Владелец",
};

const ENTRY: DocEntry = {
  id: 1,
  project_id: 1,
  parent_id: null,
  title: "Входящие",
  view: "doc",
  kind: "free",
  position: 0,
  version: 1,
  updated: T0,
  updated_by: "owner",
  updated_by_name: "Владелец",
  excerpt: "",
  links: 0,
  tasks: { total: 0, work: 0, done: 0 },
};

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("«В корзину» на странице документа: подтверждение, DELETE и переход в список", async () => {
  const { calls } = mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1/docs/5": DOC,
    "GET /api/projects/1/docs/5/margin": { links: [] },
    "GET /api/projects/1/docs/entries": [ENTRY],
    "DELETE /api/projects/1/docs/5": () => json(kbPage({ id: 5, title: "План релиза", kind: "free", deleted: T0 })),
  });
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/docs/5");

  await user.click(await screen.findByRole("button", { name: "В корзину" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(sent(calls, "DELETE", "/api/projects/1/docs/5")).toHaveLength(0);
  await user.click(within(dialog).getByRole("button", { name: "В корзину" }));

  await waitFor(() => expect(sent(calls, "DELETE", "/api/projects/1/docs/5")).toHaveLength(1));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/docs"));
});
