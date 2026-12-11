import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RoomWaitingKindSchema,
  AttentionKindSchema,
  AttentionListSchema,
  DashboardSchema,
  DateTimeSecSchema,
  FeedKindSchema,
  FeedPageSchema,
  FeedQuerySchema,
  HomeSchema,
  RunnerSchema,
  StopAllResultSchema,
  TaskEventKindSchema,
  TaskEventSchema,
} from "../src/index.ts";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.ok(schema.safeParse(v).success);
const bad = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.ok(!schema.safeParse(v).success);

const counts = { draft: 0, new: 2, work: 1, review: 0, hold: 1, done: 5, old: 0 };
const amount = { cost_usd: 1.25, tokens: 12000 };

const dproject = {
  id: 1,
  name: "sheberhana",
  path: "/r",
  state: "working",
  path_exists: true,
  counts,
  agents: [
    { project_id: 1, name: "dev-1", task_id: "SPR-8-SHARED-X", idle: false, role: "worker", since: "2026-11-25 17:38:00" },
    { project_id: 1, name: "rev", task_id: null, idle: true, agent_id: 3, since: "2026-11-25 17:00:05" },
  ],
  waiting: 2,
  usage_today: amount,
  usage_total: { cost_usd: 10, tokens: 500000 },
  last_event: { time: "2026-11-25 17:40:00", kind: "take", who: "dev-1", text: "взял", task_id: "SPR-8-SHARED-X" },
};

const dashboard = {
  projects: [dproject, { ...dproject, id: 2, state: "idle", agents: [], waiting: 0, last_event: null }],
  totals: { projects: 2, working: 1, waiting: 0, idle: 1, error: 0, agents: 2, usage_today: amount },
};

test("DashboardSchema: правильный образец проходит", () => {
  ok(DashboardSchema, dashboard);
});

test("DashboardSchema: неверные значения отклоняются", () => {
  bad(DashboardSchema, { ...dashboard, projects: [{ ...dproject, state: "busy" }] });
  bad(DashboardSchema, { ...dashboard, projects: [{ ...dproject, waiting: -1 }] });
  bad(DashboardSchema, { ...dashboard, totals: { ...dashboard.totals, agents: -1 } });
  bad(DashboardSchema, { ...dashboard, projects: [{ ...dproject, usage_today: { cost_usd: -1, tokens: 0 } }] });
  bad(DashboardSchema, {
    ...dashboard,
    projects: [{ ...dproject, last_event: { ...dproject.last_event, kind: "nope" } }],
  });
  bad(DashboardSchema, {
    ...dashboard,
    projects: [{ ...dproject, agents: [{ project_id: 1, name: "a", task_id: null, idle: true }] }],
  });
});

const item = {
  id: "e:12",
  kind: "approve",
  time: "2026-11-25 17:40:01",
  project_id: 1,
  project_name: "sheberhana",
  task_id: "SPR-8-SHARED-X",
  task_title: "Схемы",
  who: "rev",
  text: "ок",
};

test("FeedPageSchema: образцы и ошибки", () => {
  ok(FeedPageSchema, { items: [], next_before: null });
  ok(FeedPageSchema, {
    items: [
      item,
      {
        ...item,
        id: "rf:5",
        kind: "run_finished",
        task_id: null,
        task_title: null,
        run: { id: 5, role: "worker", engine: "claude", model: "opus", status: "ok", seconds: 30, cost_usd: 0.5, tokens: 100 },
      },
      { ...item, id: "x:3", kind: "budget_stop" },
      { ...item, id: "rs:6", kind: "run_started", run: { id: 6, role: "lead", engine: "codex" } },
    ],
    next_before: "abc",
  });
  bad(FeedPageSchema, { items: [{ ...item, kind: "unknown" }], next_before: null });
  bad(FeedPageSchema, { items: [{ ...item, time: "2026-11-25 17:40" }], next_before: null });
  bad(FeedPageSchema, { items: [{ ...item, run: { id: 1, role: "worker", engine: "c", tokens: -5 } }], next_before: null });
});

test("FeedKindSchema: все виды журнала плюс события запусков", () => {
  for (const k of TaskEventKindSchema.options) ok(FeedKindSchema, k);
  for (const k of ["run_started", "run_finished", "budget_stop"]) ok(FeedKindSchema, k);
  assert.equal(FeedKindSchema.options.length, TaskEventKindSchema.options.length + 3);
  assert.equal(new Set(TaskEventKindSchema.options).size, TaskEventKindSchema.options.length);
});

test("FeedQuerySchema: разбор строки запроса", () => {
  assert.deepEqual(FeedQuerySchema.parse({ kind: "take,approve", limit: "20", project: "3" }), {
    kind: ["take", "approve"],
    limit: 20,
    project: 3,
  });
  assert.deepEqual(FeedQuerySchema.parse({}), { limit: 50 });
  assert.deepEqual(FeedQuerySchema.parse({ agent: "dev-1", before: "cur" }), { agent: "dev-1", before: "cur", limit: 50 });
  bad(FeedQuerySchema, { kind: "take,nope" });
  bad(FeedQuerySchema, { limit: "0" });
  bad(FeedQuerySchema, { limit: "201" });
  bad(FeedQuerySchema, { limit: "abc" });
  bad(FeedQuerySchema, { project: "x" });
});

test("AttentionListSchema и StopAllResultSchema", () => {
  assert.deepEqual(AttentionKindSchema.options, [
    "question",
    "plan_ready",
    "kb_question",
    "mcp_request",
    "idea_waiting",
    "room_waiting",
    "fuse",
    "git_guard",
    "bounced",
    "check_failed",
    "plan_failed",
    "hold",
    "engine_limit",
    "cli_outdated",
    "run_silent",
    "budget_stop",
    "automation_off",
    "cost_drift",
    "backup_failed",
    "unmerged",
    "review_waiting",
    "stalled",
  ]);
  const a = {
    kind: "question",
    project_id: 1,
    project_name: "sheberhana",
    task_id: "SPR-8-SHARED-X",
    title: "Схемы",
    text: "вопрос",
    time: "2026-11-25 17:40:00",
    who: "dev-1",
  };
  ok(AttentionListSchema, { items: [a, { ...a, kind: "unmerged", task_id: null, title: null, who: null }] });
  ok(AttentionListSchema, { items: [{ ...a, kind: "plan_ready", task_id: null, title: null, who: "lead", plan_id: 3 }] });
  ok(AttentionListSchema, { items: [{ ...a, kind: "kb_question", task_id: null, title: null, who: "lead", question_id: 4 }] });
  bad(AttentionListSchema, { items: [{ ...a, kind: "kb_question", question_id: 1.5 }] });
  ok(AttentionListSchema, { items: [{ ...a, kind: "mcp_request", task_id: null, title: null, mcp_request_id: 2, mcp_tool: "approve_plan" }] });
  bad(AttentionListSchema, { items: [{ ...a, kind: "mcp_request", mcp_request_id: "2" }] });
  // чат команды: подвид, номер темы (null — общий чат) и ссылка
  assert.deepEqual(RoomWaitingKindSchema.options, ["retest", "draft_task", "agent_proposal", "escalated", "conclusion", "spend_cap"]);
  const room = { ...a, kind: "room_waiting", task_id: null, room_waiting: "conclusion", topic_num: 3, room_link: "/p/1/room/3" };
  ok(AttentionListSchema, { items: [room, { ...room, room_waiting: "spend_cap", topic_num: null, room_link: "/p/1/chat" }] });
  bad(AttentionListSchema, { items: [{ ...room, room_waiting: "other" }] });
  bad(AttentionListSchema, { items: [{ ...room, topic_num: 0 }] });
  // зависший запуск: нет вывода N минут
  const silent = {
    ...a,
    kind: "run_silent",
    engine: "claude",
    model: "opus",
    run_id: 42,
    last_output: "2026-11-25 17:10:00",
    silent_minutes: 30,
    last_step: "npm test",
  };
  ok(AttentionListSchema, { items: [silent, { ...silent, silent_minutes: 0 }] });
  bad(AttentionListSchema, { items: [{ ...silent, silent_minutes: -1 }] });
  bad(AttentionListSchema, { items: [{ ...silent, silent_minutes: 1.5 }] });
  bad(AttentionListSchema, { items: [{ ...silent, run_id: 4.2 }] });
  bad(AttentionListSchema, { items: [{ ...silent, last_output: "2026-11-25 17:10" }] });
  // цена дня расходится с ccusage: пункт без проекта
  const drift = {
    ...a,
    kind: "cost_drift",
    project_id: 0,
    project_name: "",
    task_id: null,
    title: null,
    who: null,
    engine: "claude",
    cost_day: "2026-11-25",
    ours_usd: 0.1 + 0.2,
    ccusage_usd: 1.25,
    diff_pct: -76,
  };
  ok(AttentionListSchema, { items: [drift, { ...drift, ccusage_usd: 0, diff_pct: null }] });
  bad(AttentionListSchema, { items: [{ ...drift, cost_day: "25.11.2026" }] });
  bad(AttentionListSchema, { items: [{ ...drift, ours_usd: -0.01 }] });
  bad(AttentionListSchema, { items: [{ ...drift, ccusage_usd: -1 }] });
  bad(AttentionListSchema, { items: [{ ...drift, diff_pct: "5" }] });
  bad(AttentionListSchema, { items: [{ ...a, kind: "plan_failed", plan_id: 1.5 }] });
  bad(AttentionListSchema, { items: [{ ...a, kind: "other" }] });
  bad(AttentionListSchema, { items: [{ ...a, time: "2026-11-25 17:40" }] });
  ok(StopAllResultSchema, { stopped: [{ project_id: 1, name: "dev-1" }] });
  bad(StopAllResultSchema, { stopped: [{ name: "dev-1" }] });
});

test("TaskEventSchema: kind необязателен", () => {
  const e = { id: 1, task_id: "SPR-8-SHARED-X", time: "2026-11-25 17:40", who: "lead", text: "создана" };
  ok(TaskEventSchema, e);
  ok(TaskEventSchema, { ...e, kind: "created" });
  bad(TaskEventSchema, { ...e, kind: "nope" });
});

test("RunnerSchema: since необязателен", () => {
  const r = { project_id: 1, name: "dev-1", task_id: null, alive: true, idle: true };
  ok(RunnerSchema, r);
  ok(RunnerSchema, { ...r, since: "2026-11-25 17:38:00" });
  bad(RunnerSchema, { ...r, since: "2026-11-25 17:38" });
  ok(DateTimeSecSchema, "2026-11-25 17:38:00");
});

test("HomeSchema: ровно 14 дней, не больше 5 строк топа", () => {
  const c = { created: 1, taken: 1, merged: 1, held: 0, returned: 0 };
  const day = (i: number) => ({ date: `2026-11-${String(13 + i).padStart(2, "0")}`, merged: 0, returned: 0, avg_minutes: 0, cost_usd: 0 });
  const top = { key: "agent:1", agent_id: 1, label: "Бэкенд · Sonnet", owner_stars: 4.5, first_time_pct: 80, merged: 5 };
  const home = {
    date: "2026-11-26",
    project_id: null,
    today: c,
    yesterday: c,
    days: Array.from({ length: 14 }, (_, i) => day(i)),
    live: [],
    top_agents: [top],
    usage_today: amount,
    usage_14d: amount,
  };
  ok(HomeSchema, home);
  bad(HomeSchema, { ...home, days: home.days.slice(1) });
  bad(HomeSchema, { ...home, top_agents: Array.from({ length: 6 }, () => top) });
  bad(HomeSchema, { ...home, today: { ...c, merged: -1 } });
});
