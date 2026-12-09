import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AutopilotAction, AutopilotSettings, UpdateAutopilotSettings } from "@sheberhana/shared";
import { json, mockApi, renderAt, sent } from "../../../test/helpers.tsx";
import { dashboard, dashboardProject, project } from "../../../test/fixtures.ts";

vi.mock("../overview/DashboardOverview.tsx", () => ({
  ANCHOR: { waiting: "dashboard-waiting", agents: "dashboard-agents" },
}));
vi.mock("../attention/AttentionList.tsx", () => ({
  AttentionList: ({ empty }: { empty?: React.ReactNode }) => (
    <div>
      блок:attention<div data-testid="empty-slot">{empty}</div>
    </div>
  ),
}));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const HOME = {
  date: "2026-12-02",
  project_id: null,
  today: { created: 0, taken: 0, merged: 0, held: 0, returned: 0 },
  yesterday: { created: 0, taken: 0, merged: 0, held: 0, returned: 0 },
  days: Array.from({ length: 14 }, (_, i) => ({
    date: `2026-11-${String(19 + i).padStart(2, "0")}`,
    merged: 0,
    returned: 0,
    avg_minutes: 0,
    cost_usd: 0,
  })),
  live: [],
  top_agents: [],
  usage_today: { cost_usd: 0, tokens: 0 },
  usage_14d: { cost_usd: 0, tokens: 0 },
};

const ALPHA = project({ id: 1, name: "alpha" });
const BETA = project({ id: 2, name: "beta", path: "/work/beta" });
const TWO_PROJECTS_DASH = dashboard({
  projects: [
    dashboardProject({ id: 1, name: "alpha" }),
    dashboardProject({ id: 2, name: "beta", path: "/work/beta" }),
  ],
  totals: { ...dashboard().totals, projects: 2 },
});

function settings(over: Partial<AutopilotSettings> = {}): AutopilotSettings {
  return { enabled: false, plan_max: 8, hourly_max: 20, disabled_reason: "", ...over };
}

function action(over: Partial<AutopilotAction> = {}): AutopilotAction {
  return {
    id: 10,
    project_id: 1,
    item_kind: "kb_question",
    action: "answer_kb_question",
    task_id: null,
    plan_id: null,
    question_id: 3,
    item_key: "kb_question:3:2026-12-02 10:00:00",
    text: "Принят выбор техлида: SQLite",
    status: "ok",
    error: "",
    created: "2026-12-02 10:05:00",
    undone_at: null,
    undone_by: null,
    undoable: true,
    ...over,
  };
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("один проект (?project=1): переключатель в шапке шлёт PUT { enabled } и обновляет состояние", async () => {
  let state = settings({ enabled: false, disabled_reason: "предел 20 в час" });
  const { calls } = mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [ALPHA, BETA],
    "GET /api/dashboard": TWO_PROJECTS_DASH,
    "GET /api/dashboard/home": HOME,
    "GET /api/projects/1/autopilot": () => json(state),
    "PUT /api/projects/1/autopilot": async (req: Request) => {
      const patch = (await req.json()) as UpdateAutopilotSettings;
      state = { ...state, ...patch, disabled_reason: patch.enabled ? "" : state.disabled_reason };
      return json(state);
    },
    "GET /api/autopilot/actions": [],
    "GET /api/owner-todos": [],
  });

  const user = userEvent.setup();
  renderAt("/?project=1");

  const sw = await screen.findByRole("switch", { name: "Автопилот" });
  expect(sw.getAttribute("aria-checked")).toBe("false");
  expect(screen.getByText("предохранитель")).toBeTruthy();

  await user.click(sw);
  await waitFor(() => expect(screen.getByRole("switch", { name: "Автопилот" }).getAttribute("aria-checked")).toBe("true"));
  expect(screen.queryByText("предохранитель")).toBeNull();
  expect(sent(calls, "PUT", "/api/projects/1/autopilot").map((c) => c.body)).toEqual([{ enabled: true }]);
  // другие проекты не запрашивались
  expect(calls.some((c) => c.url === "/api/projects/2/autopilot")).toBe(false);
});

test("один проект: синхронный throw при переключении не ломает шапку и показывает ошибку", async () => {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [ALPHA],
    "GET /api/dashboard": dashboard(),
    "GET /api/dashboard/home": HOME,
    "GET /api/projects/1/autopilot": settings({ enabled: true }),
    "GET /api/autopilot/actions": [],
    "GET /api/owner-todos": [],
  });

  const user = userEvent.setup();
  renderAt("/?project=1");

  const sw = await screen.findByRole("switch", { name: "Автопилот" });
  expect(sw.getAttribute("aria-checked")).toBe("true");

  vi.stubGlobal("fetch", () => {
    throw new Error("Синхронный сбой сети");
  });

  await user.click(sw);
  expect(await screen.findByText("Синхронный сбой сети")).toBeTruthy();
  expect(screen.getByRole("switch", { name: "Автопилот" }).getAttribute("aria-checked")).toBe("true");
});

test("все проекты (/): кнопка «Автопилот: вкл в N из M» открывает список проектов и шлёт PUT", async () => {
  const byProject = new Map<number, AutopilotSettings>([
    [1, settings({ enabled: true })],
    [2, settings({ enabled: false, disabled_reason: "лимит 20 в час" })],
  ]);

  const { calls } = mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [ALPHA, BETA],
    "GET /api/dashboard": TWO_PROJECTS_DASH,
    "GET /api/dashboard/home": HOME,
    "GET /api/projects/1/autopilot": () => json(byProject.get(1)!),
    "GET /api/projects/2/autopilot": () => json(byProject.get(2)!),
    "PUT /api/projects/2/autopilot": async (req: Request) => {
      const patch = (await req.json()) as UpdateAutopilotSettings;
      const next = { ...byProject.get(2)!, ...patch, disabled_reason: patch.enabled ? "" : byProject.get(2)!.disabled_reason };
      byProject.set(2, next);
      return json(next);
    },
    "GET /api/autopilot/actions": [],
    "GET /api/owner-todos": [],
  });

  const user = userEvent.setup();
  renderAt("/");

  const trigger = await screen.findByRole("button", { name: /Автопилот: вкл в 1 из 2/ });
  // рядом с кнопкой «Общая доска» в шапке
  const actionsSlot = trigger.closest('[data-slot="page-actions"]');
  expect(actionsSlot).toBeTruthy();
  expect(within(actionsSlot as HTMLElement).getByRole("link", { name: "Общая доска" })).toBeTruthy();

  await user.click(trigger);
  const swAlpha = await screen.findByRole("switch", { name: "Автопилот: alpha" });
  const swBeta = screen.getByRole("switch", { name: "Автопилот: beta" });
  expect(swAlpha.getAttribute("aria-checked")).toBe("true");
  expect(swBeta.getAttribute("aria-checked")).toBe("false");
  expect(screen.getByText(/лимит 20 в час/)).toBeTruthy();

  await user.click(swBeta);
  await waitFor(() => expect(screen.getByRole("switch", { name: "Автопилот: beta" }).getAttribute("aria-checked")).toBe("true"));
  await waitFor(() => expect(screen.getByTestId("autopilot-multi-toggle").textContent).toContain("Автопилот: вкл в 2 из 2"));
  expect(sent(calls, "PUT", "/api/projects/2/autopilot").map((c) => c.body)).toEqual([{ enabled: true }]);
});

test("«Решил автопилот»: пустой список свёрнут в строку «Автопилот пока ничего не решал» под WorkingLine", async () => {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [ALPHA],
    "GET /api/dashboard": dashboard(),
    "GET /api/dashboard/home": HOME,
    "GET /api/projects/1/autopilot": settings(),
    "GET /api/autopilot/actions": [],
    "GET /api/owner-todos": [],
  });

  renderAt("/");

  const working = await screen.findByTestId("working-line");
  const empty = await screen.findByTestId("autopilot-decisions-empty");
  expect(empty.textContent).toBe("Автопилот пока ничего не решал");
  expect(working.compareDocumentPosition(empty) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByRole("heading", { name: /Решил автопилот/ })).toBeNull();
});

test("«Решил автопилот»: ссылки на задачу/план/вопрос, пометка ошибки, «Отменить» только при undoable, POST …/undo обновляет список и панель", async () => {
  let list: AutopilotAction[] = [
    action({
      id: 11,
      project_id: 1,
      action: "answer_kb_question",
      question_id: 7,
      text: "Ответил на вопрос базы знаний",
      undoable: true,
    }),
    action({
      id: 12,
      project_id: 2,
      action: "approve_plan",
      plan_id: 5,
      question_id: null,
      text: "Утверждён план на 3 задачи",
      undoable: false,
    }),
    action({
      id: 13,
      project_id: 1,
      action: "merge",
      task_id: "SPR-57-WEB-DEMO",
      question_id: null,
      text: "Не удалось влить ветку",
      status: "failed",
      error: "конфликт с main",
      undoable: false,
    }),
  ];

  const { calls } = mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [ALPHA, BETA],
    "GET /api/dashboard": TWO_PROJECTS_DASH,
    "GET /api/dashboard/home": HOME,
    "GET /api/projects/1/autopilot": settings({ enabled: true }),
    "GET /api/projects/2/autopilot": settings({ enabled: false }),
    "GET /api/autopilot/actions": () => json(list),
    "GET /api/owner-todos": [],
    "POST /api/autopilot/actions/11/undo": () => {
      const updated: AutopilotAction = {
        ...list[0]!,
        undone_at: "2026-12-02 10:15:00",
        undone_by: "owner",
        undoable: false,
      };
      list = [updated, list[1]!, list[2]!];
      return json(updated);
    },
  });

  const user = userEvent.setup();
  renderAt("/");

  const section = await screen.findByTestId("autopilot-decisions");
  const working = screen.getByTestId("working-line");
  expect(working.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(section).getByRole("heading", { name: /Решил автопилот/ })).toBeTruthy();

  // проверяем строки: ссылки и пометка ошибки
  const row11 = section.querySelector<HTMLElement>('[data-action-id="11"]')!;
  const row12 = section.querySelector<HTMLElement>('[data-action-id="12"]')!;
  const row13 = section.querySelector<HTMLElement>('[data-action-id="13"]')!;

  expect(within(row11).getByRole("link", { name: "Вопрос #7" }).getAttribute("href")).toBe("/p/1/kb/questions#q-7");
  expect(within(row12).getByRole("link", { name: "План #5" }).getAttribute("href")).toBe("/p/2/plans/5");
  expect(within(row12).getByRole("link", { name: "beta" }).getAttribute("href")).toBe("/p/2");
  expect(within(row13).getByRole("link", { name: "SPR-57-WEB-DEMO" }).getAttribute("href")).toBe("/p/1/tasks/SPR-57-WEB-DEMO");
  expect(within(row13).getByText("Ошибка")).toBeTruthy();
  expect(within(row13).getByText("конфликт с main")).toBeTruthy();

  // у неотменяемых решений кнопки «Отменить» нет
  expect(within(row12).queryByRole("button", { name: "Отменить" })).toBeNull();
  expect(within(row13).queryByRole("button", { name: "Отменить" })).toBeNull();

  // у отменяемого решения есть кнопка «Отменить» -> подтверждение -> POST .../undo -> обновление списка и dashboard
  const dashCallsBefore = calls.filter((c) => c.url === "/api/dashboard").length;
  const actionCallsBefore = calls.filter((c) => c.url === "/api/autopilot/actions").length;

  await user.click(within(row11).getByRole("button", { name: "Отменить" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("Отменить решение автопилота?");

  await user.click(within(dialog).getByRole("button", { name: "Отменить решение" }));

  await waitFor(() => expect(sent(calls, "POST", "/api/autopilot/actions/11/undo")).toHaveLength(1));
  await waitFor(() => expect(within(row11).queryByRole("button", { name: "Отменить" })).toBeNull());
  expect(within(row11).getByText("Отменено")).toBeTruthy();
  await waitFor(() => expect(calls.filter((c) => c.url === "/api/autopilot/actions").length).toBeGreaterThan(actionCallsBefore));
  await waitFor(() => expect(calls.filter((c) => c.url === "/api/dashboard").length).toBeGreaterThan(dashCallsBefore));
});

test("«Решил автопилот»: 409 при отмене показывает текст ошибки у строки", async () => {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [ALPHA],
    "GET /api/dashboard": dashboard(),
    "GET /api/dashboard/home": HOME,
    "GET /api/projects/1/autopilot": settings({ enabled: true }),
    "GET /api/autopilot/actions": [action({ id: 21, undoable: true, text: "Утвердил план" })],
    "GET /api/owner-todos": [],
    "POST /api/autopilot/actions/21/undo": () => json({ error: "conflict", message: "задачу уже взял исполнитель" }, 409),
  });

  const user = userEvent.setup();
  renderAt("/");

  const section = await screen.findByTestId("autopilot-decisions");
  const row = section.querySelector<HTMLElement>('[data-action-id="21"]')!;

  await user.click(within(row).getByRole("button", { name: "Отменить" }));
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Отменить решение" }));

  // окно закрылось, ошибка показана прямо у строки
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(await within(row).findByText("задачу уже взял исполнитель")).toBeTruthy();
});

test("«Решил автопилот»: ошибка загрузки списка показывает «Повторить» и восстанавливается", async () => {
  let fail = true;
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [ALPHA],
    "GET /api/dashboard": dashboard(),
    "GET /api/dashboard/home": HOME,
    "GET /api/projects/1/autopilot": settings(),
    "GET /api/autopilot/actions": () =>
      fail ? json({ error: "internal", message: "Журнал недоступен" }, 500) : json([action({ id: 31, undoable: false })]),
    "GET /api/owner-todos": [],
  });

  const user = userEvent.setup();
  renderAt("/");

  expect(await screen.findByText("Не удалось загрузить решения автопилота")).toBeTruthy();
  expect(within(screen.getByRole("region", { name: "Решил автопилот" })).getByText("Журнал недоступен")).toBeTruthy();

  fail = false;
  await user.click(within(screen.getByRole("region", { name: "Решил автопилот" })).getByRole("button", { name: "Повторить" }));
  expect(await screen.findByTestId("autopilot-decisions")).toBeTruthy();
});

test("«Решил автопилот»: синхронный throw при отмене обрабатывается и не ломает окно", async () => {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [ALPHA],
    "GET /api/dashboard": dashboard(),
    "GET /api/dashboard/home": HOME,
    "GET /api/projects/1/autopilot": settings({ enabled: true }),
    "GET /api/autopilot/actions": [action({ id: 41, undoable: true })],
    "GET /api/owner-todos": [],
  });

  const user = userEvent.setup();
  renderAt("/");

  const section = await screen.findByTestId("autopilot-decisions");
  const row = section.querySelector<HTMLElement>('[data-action-id="41"]')!;
  await user.click(within(row).getByRole("button", { name: "Отменить" }));
  const dialog = await screen.findByRole("alertdialog");

  vi.stubGlobal("fetch", () => {
    throw new Error("Синхронный сбой отмены");
  });

  await user.click(within(dialog).getByRole("button", { name: "Отменить решение" }));
  expect(await within(dialog).findByText("Синхронный сбой отмены")).toBeTruthy();
});

test("человек со своим входом не видит ни переключатель автопилота, ни блок «Решил автопилот»", async () => {
  const { calls } = mockApi({
    "GET /api/health": HEALTH,
    "GET /api/me": {
      actor: { kind: "user", user_id: 2, name: "Аня" },
      user: {
        id: 2,
        name: "Аня",
        telegram_user_id: 123,
        telegram_username: "anya",
        created: "2026-12-01 10:00:00",
        disabled: false,
        is_owner: false,
      },
      projects: [{ id: 1, name: "alpha", role: "member" }],
    },
    "GET /api/projects": [ALPHA],
    "GET /api/dashboard": () => json({ error: "forbidden", message: "только владельцу" }, 403),
    "GET /api/me/waiting": {
      user: { id: 2, name: "Аня", owner: false },
      items: [],
      reminders: [],
      unread: 0,
    },
  });

  renderAt("/");

  expect(await screen.findByText("Ничего не ждёт")).toBeTruthy();
  expect(screen.queryByTestId("autopilot-multi-toggle")).toBeNull();
  expect(screen.queryByTestId("autopilot-single-toggle")).toBeNull();
  expect(screen.queryByTestId("autopilot-decisions")).toBeNull();
  expect(screen.queryByTestId("autopilot-decisions-empty")).toBeNull();
  expect(screen.queryByRole("heading", { name: /Решил автопилот/ })).toBeNull();
  expect(calls.some((c) => c.url.includes("/autopilot"))).toBe(false);
});
