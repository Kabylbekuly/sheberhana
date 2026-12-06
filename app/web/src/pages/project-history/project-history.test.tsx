import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockApi, type ApiCall } from "../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../test/legacy-pages.tsx";
import { agent, dashboard, feedItem, feedPage, project } from "../../test/fixtures.ts";
import { pickOption } from "../../test/select.ts";

vi.mock("../project-overview/Summary.tsx", () => ({ Summary: () => <h2>сводка</h2> }));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(feed: unknown = feedPage()) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/dashboard": dashboard(),
    "GET /api/agents": [agent({ name: "dev-1" }), agent({ id: 4, name: "rev-1" })],
    "GET /api/dashboard/feed": feed,
  });
}

const feedUrls = (calls: ApiCall[]) => calls.filter((c) => c.url.startsWith("/api/dashboard/feed")).map((c) => c.url);

test("история: лента только этого проекта, по умолчанию без служебных", async () => {
  const { calls } = api(
    feedPage({
      items: [
        feedItem({ id: "e:1", kind: "approve", text: "всё хорошо" }),
        feedItem({ id: "e:2", kind: "hold", text: "что делать?", task_id: null, task_title: null }),
      ],
    }),
  );
  renderAt("/p/1/overview?tab=history");
  await waitFor(() => expect(document.querySelectorAll("li[data-kind]")).toHaveLength(2));
  expect(feedUrls(calls)[0]).toContain("project=1");
  expect(feedUrls(calls)[0]).toContain("important=1");
});

test("история: фильтр по виду события и по агенту уходит в запрос", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/p/1/overview?tab=history");
  await waitFor(() => expect(document.querySelectorAll("li[data-kind]")).toHaveLength(1));

  await user.click(screen.getByRole("radio", { name: "Паузы" }));
  await waitFor(() => expect(feedUrls(calls).at(-1)).toContain("kind=hold,hold_owner,hold_auto,resume"));
  expect(feedUrls(calls).at(-1)).toContain("project=1");

  await pickOption(user, screen.getByRole("combobox", { name: "Агент" }), "rev-1");
  await waitFor(() => expect(feedUrls(calls).at(-1)).toContain("agent=rev-1"));
  expect(feedUrls(calls).at(-1)).toContain("project=1");
});
