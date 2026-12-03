import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt, sent } from "../../../test/helpers.tsx";
import {
  kbPage,
  kbProposalView,
  kbTree,
  kbTreeItem,
  model,
  plan,
  planDetail,
  project,
} from "../../../test/fixtures.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const P = "/api/projects/1";

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ESTIMATE = {
  engine: "claude",
  model: "claude-sonnet-5-5",
  sections: 7,
  per_section_usd: 0.5,
  total_usd: 3.5,
  source: "catalog",
  default_budget_usd: null,
};

const FILL = [
  { key: "architecture", role: "architect", status: "done", run_id: 1, cost_usd: 0.4, proposals: 1, error: "" },
  { key: "api", role: "backend", status: "running", run_id: 2, cost_usd: 0.1, proposals: 0, error: "" },
];

function base(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/models": [model({ id: 1, name: "Sonnet", engine: "claude" })],
    [`GET ${P}/kb/fill/estimate`]: ESTIMATE,
    ...extra,
  });
}

test("пустая база показывает призыв с ролями; запуск шлёт выбранные разделы и потолок", async () => {
  const user = userEvent.setup();
  const { calls } = base({
    [`GET ${P}/kb`]: kbTree({ pages: [], blank: true, open_questions: 0 }),
    [`POST ${P}/kb/fill`]: () => json(plan({ id: 8, kind: "kb_fill", status: "running" }), 201),
    [`GET ${P}/plans/8`]: planDetail({ id: 8, kind: "kb_fill", status: "running", fill: FILL as never }),
    [`GET ${P}/plans/8/kb`]: [],
  });
  renderAt("/p/1/kb");
  const call = await screen.findByRole("region", { name: "Наполнить базу" });
  expect(within(call).getByText(/архитектор — «Архитектуру»/)).toBeTruthy();
  await user.click(within(call).getByRole("button", { name: "Наполнить базу" }));

  const form = await screen.findByRole("form", { name: /Запуск/ });
  expect(await within(form).findByText(/≈ \$3\.50/)).toBeTruthy();
  await user.click(within(form).getByRole("checkbox", { name: /Глоссарий/ }));
  await user.type(within(form).getByLabelText(/Потолок расхода/), "2.5");
  await user.click(within(form).getByRole("button", { name: "Запустить" }));

  await waitFor(() => expect(sent(calls, "POST", `${P}/kb/fill`)).toHaveLength(1));
  const body = sent(calls, "POST", `${P}/kb/fill`)[0]!.body as { sections: string[]; budget_usd: number };
  expect(body.sections).toEqual(["architecture", "data", "api", "web", "build", "decisions"]);
  expect(body.budget_usd).toBe(2.5);

  // ход плана
  const steps = await screen.findByRole("list", { name: "Ход плана" });
  expect(within(steps).getByText("готово")).toBeTruthy();
  expect(within(steps).getByText("пишется")).toBeTruthy();
});

test("ход плана: «Принять всё» и принять одну", async () => {
  const user = userEvent.setup();
  const { calls } = base({
    [`GET ${P}/kb`]: kbTree({ pages: [], blank: true, open_questions: 0 }),
    [`POST ${P}/kb/fill`]: () => json(plan({ id: 8, kind: "kb_fill", status: "ready" }), 201),
    [`GET ${P}/plans/8`]: planDetail({ id: 8, kind: "kb_fill", status: "ready", fill: FILL as never }),
    [`GET ${P}/plans/8/kb`]: [
      kbProposalView({ id: 21, title: "Архитектура", role: "architect" }),
      kbProposalView({ id: 22, title: "API", role: "backend" }),
    ],
    [`POST ${P}/kb/proposals/accept-all`]: { accepted: [], failed: [] },
    [`POST ${P}/kb/proposals/21/accept`]: { proposal: kbProposalView({ id: 21 }), page: null },
  });
  renderAt("/p/1/kb");
  await user.click(await screen.findByRole("button", { name: "Наполнить базу" }));
  await user.click(await screen.findByRole("button", { name: "Запустить" }));

  const section = await screen.findByRole("region", { name: "Предложенные страницы" });
  await user.click(await within(section).findByRole("button", { name: "Принять «Архитектура»" }));
  await waitFor(() => expect(sent(calls, "POST", `${P}/kb/proposals/21/accept`)).toHaveLength(1));
  await user.click(within(section).getByRole("button", { name: /Принять всё/ }));
  await waitFor(() => expect(sent(calls, "POST", `${P}/kb/proposals/accept-all`)).toHaveLength(1));
  expect(sent(calls, "POST", `${P}/kb/proposals/accept-all`)[0]!.body).toEqual({ plan_id: 8 });
});

test("значки роли и «устарела» в дереве и на странице; «Обновить» открывает окно с разделом", async () => {
  const user = userEvent.setup();
  base({
    [`GET ${P}/kb`]: kbTree({
      pages: [
        kbTreeItem({ id: 3, title: "API", role: "backend", stale_by: "SPR-7-SERVER-X" }),
        kbTreeItem({ id: 4, title: "Журнал задач", position: 1 }),
      ],
    }),
    [`GET ${P}/kb/pages/3`]: {
      ...kbPage({ id: 3, title: "API", body: "Маршруты.", role: "backend", stale_by: "SPR-7-SERVER-X", sources: ["app/server/src/api"] }),
      links: [],
      backlinks: [],
    },
  });
  renderAt("/p/1/kb/3");
  const tree = await screen.findByRole("navigation", { name: "Дерево страниц" });
  expect(within(tree).getByText("устарела")).toBeTruthy();
  expect(within(tree).getByText(/бэкенд/)).toBeTruthy();
  const article = await screen.findByRole("article");
  expect(await within(article).findByText("устарела")).toBeTruthy();
  expect(within(article).getByText("бэкенд")).toBeTruthy();
  expect(within(article).getByText(/app\/server\/src\/api/)).toBeTruthy();
  expect(within(article).getByRole("link", { name: "SPR-7-SERVER-X" }).getAttribute("href")).toBe("/p/1/tasks/SPR-7-SERVER-X");

  await user.click(within(article).getByRole("button", { name: "Обновить" }));
  const form = await screen.findByRole("form", { name: /Запуск/ });
  expect((within(form).getByRole("checkbox", { name: /API/ }) as HTMLElement).getAttribute("data-state")).toBe("checked");
  expect((within(form).getByRole("checkbox", { name: /Глоссарий/ }) as HTMLElement).getAttribute("data-state")).toBe("unchecked");
});

test("«Журнал задач» — ссылка в боковой панели, записи ведут на задачи", async () => {
  base({
    [`GET ${P}/kb`]: kbTree({ pages: [kbTreeItem({ id: 4, title: "Журнал задач" })] }),
    [`GET ${P}/kb/pages/4`]: {
      ...kbPage({ id: 4, title: "Журнал задач", kind: "free", body: "- [[SPR-9-WEB-X]] — Сделали · frontend · готово" }),
      links: [],
      backlinks: [],
    },
    [`GET ${P}/tasks`]: [],
    "GET /api/agents": [],
  });
  renderAt("/p/1/kb/4");
  const aside = await screen.findByRole("complementary", { name: "Страницы базы знаний" });
  expect(within(aside).getAllByRole("link", { name: "Журнал задач" }).some((a) => a.getAttribute("href") === "/p/1/kb/4")).toBe(true);
  const article = await screen.findByRole("article");
  await waitFor(() => expect(within(article).getByText("SPR-9-WEB-X")).toBeTruthy());
});
