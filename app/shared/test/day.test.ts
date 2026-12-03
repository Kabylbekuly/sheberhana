import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AllDayListSchema,
  AllDayReportSchema,
  DAY_LIST_DEFAULT,
  DAY_LIST_MAX,
  DayDateSchema,
  DayListItemSchema,
  DayListQuerySchema,
  DayReportSchema,
  DayTaskSchema,
} from "../src/index.ts";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.equal(schema.safeParse(v).success, true);
const bad = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.equal(schema.safeParse(v).success, false);

const task = { id: "SPR-1-SERVER-A", title: "А", area: "SERVER" };
const usage = { tokens: 10, cost_usd: 0.5, runs: 1, by_agent: [{ key: "dev-1", tokens: 10, cost_usd: 0.5, runs: 1 }], by_model: [] };
const report = {
  date: "2026-11-25",
  done: [{ ...task, owner: "dev-1", time: "2026-11-25 10:00", merged: true }],
  merged: [{ ...task, time: "2026-11-25 11:00" }],
  bounced: [{ ...task, time: "2026-11-25 11:00", reason: "конфликт" }],
  held: [{ ...task, time: "2026-11-25 12:00", reason: "вопрос", kind: "hold_owner" }],
  created: [],
  usage,
  plan: null,
};

test("DayDateSchema: только существующие даты YYYY-MM-DD", () => {
  ok(DayDateSchema, "2026-11-25");
  ok(DayDateSchema, "2028-02-29");
  bad(DayDateSchema, "2026-02-29");
  bad(DayDateSchema, "2026-13-45");
  bad(DayDateSchema, "2026-11-31");
  bad(DayDateSchema, "2026-1-05");
  bad(DayDateSchema, "2026-11-25 10:00");
});

test("DayTaskSchema: owner необязателен", () => {
  ok(DayTaskSchema, task);
  ok(DayTaskSchema, { ...task, owner: "dev-1" });
  bad(DayTaskSchema, { ...task, id: "плохой" });
});

test("DayReportSchema: прошлый день без плана, сегодня — с планом", () => {
  ok(DayReportSchema, report);
  ok(DayReportSchema, {
    ...report,
    plan: {
      in_work: [task],
      in_review: [],
      ready: [task],
      blocked: [{ ...task, reason: "SPR-1-SERVER-A ждёт слияния SPR-1-WEB-B (sheber merge)" }],
      waiting_owner: [{ ...task, reason: "вопрос", kind: null }],
    },
  });
  bad(DayReportSchema, { ...report, held: [{ ...task, time: "2026-11-25 12:00", reason: "x", kind: "note" }] });
  bad(DayReportSchema, { ...report, done: [{ ...task, time: "2026-11-25 10:00" }] });
  bad(DayReportSchema, { ...report, usage: { ...usage, tokens: -1 } });
  bad(DayReportSchema, { ...report, date: "2026-13-45" });
  const { plan: _plan, ...noPlan } = report;
  bad(DayReportSchema, noPlan);
});

test("DayListItemSchema и DayListQuerySchema", () => {
  ok(DayListItemSchema, { date: "2026-11-25", done: 2, merged: 1, cost_usd: 0.8 });
  bad(DayListItemSchema, { date: "2026-11-25", done: -1, merged: 1, cost_usd: 0 });
  assert.equal(DayListQuerySchema.parse({}).limit, DAY_LIST_DEFAULT);
  assert.equal(DayListQuerySchema.parse({ limit: "7" }).limit, 7);
  assert.equal(DAY_LIST_MAX, 365);
  bad(DayListQuerySchema, { limit: "0" });
  bad(DayListQuerySchema, { limit: "366" });
  bad(DayListQuerySchema, { limit: "abc" });
});

test("AllDayReportSchema: отчёты вложены по проектам, итоги с расходом", () => {
  const all = {
    date: "2026-11-25",
    today: false,
    totals: { done: 1, merged: 1, bounced: 1, usage },
    projects: [{ project_id: 1, project_name: "alpha", report }],
  };
  ok(AllDayReportSchema, all);
  ok(AllDayReportSchema, { ...all, projects: [] });
  bad(AllDayReportSchema, { ...all, today: undefined });
  bad(AllDayReportSchema, { ...all, totals: { ...all.totals, done: -1 } });
  bad(AllDayReportSchema, { ...all, projects: [{ project_id: 0, project_name: "x", report }] });
  bad(AllDayReportSchema, { ...all, projects: [{ project_id: 1, project_name: "x", report: { ...report, plan: undefined } }] });
});

test("AllDayListSchema: дни с числом проектов", () => {
  ok(AllDayListSchema, [{ date: "2026-11-25", done: 2, merged: 1, cost_usd: 0.8, projects: 2 }]);
  bad(AllDayListSchema, [{ date: "2026-11-25", done: 2, merged: 1, cost_usd: 0.8 }]);
  bad(AllDayListSchema, [{ date: "2026-11-25", done: 2, merged: 1, cost_usd: 0.8, projects: -1 }]);
});
