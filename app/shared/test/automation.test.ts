import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateAutomationSchema, UpdateAutomationSchema, automationPairError, cronMatches, parseCron } from "../src/index.ts";

const cron = (expr: string) => {
  const r = parseCron(expr);
  assert.ok(r.ok, `${expr}: ${r.ok ? "" : r.error}`);
  return r.cron;
};
// местное время, как у сервиса
const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi);

test("cron */15 * * * *: каждые 15 минут", () => {
  const c = cron("*/15 * * * *");
  assert.deepEqual(c.minute, [0, 15, 30, 45]);
  assert.equal(c.hour.length, 24);
  assert.ok(cronMatches(c, at(2026, 11, 29, 10, 0)));
  assert.ok(cronMatches(c, at(2026, 11, 29, 23, 45)));
  assert.ok(!cronMatches(c, at(2026, 11, 29, 10, 1)));
  assert.ok(!cronMatches(c, at(2026, 11, 29, 10, 14)));
});

test("cron 0 3 * * 1,3,5: в 03:00 по понедельникам, средам и пятницам", () => {
  const c = cron("0 3 * * 1,3,5");
  assert.deepEqual(c.weekday, [1, 3, 5]);
  // 2026-11-30 — понедельник
  assert.ok(cronMatches(c, at(2026, 11, 30, 3, 0)));
  assert.ok(cronMatches(c, at(2026, 12, 2, 3, 0)));
  assert.ok(cronMatches(c, at(2026, 12, 4, 3, 0)));
  assert.ok(!cronMatches(c, at(2026, 12, 1, 3, 0)), "вторник");
  assert.ok(!cronMatches(c, at(2026, 11, 29, 3, 0)), "воскресенье");
  assert.ok(!cronMatches(c, at(2026, 11, 30, 3, 1)));
  assert.ok(!cronMatches(c, at(2026, 11, 30, 4, 0)));
});

test("cron: день недели 7 — воскресенье; оба поля дня — достаточно любого", () => {
  assert.ok(cronMatches(cron("0 0 * * 7"), at(2026, 11, 29, 0, 0)));
  const both = cron("0 0 1 * 1");
  assert.ok(cronMatches(both, at(2026, 12, 1, 0, 0)), "1-е число, вторник");
  assert.ok(cronMatches(both, at(2026, 11, 30, 0, 0)), "понедельник, не 1-е");
  assert.ok(!cronMatches(both, at(2026, 12, 2, 0, 0)));
  const dayOnly = cron("30 12 15 6 *");
  assert.ok(cronMatches(dayOnly, at(2027, 6, 15, 12, 30)));
  assert.ok(!cronMatches(dayOnly, at(2027, 7, 15, 12, 30)));
});

test("cron: ошибочные выражения", () => {
  for (const bad of [
    "",
    "* * * *",
    "* * * * * *",
    "60 * * * *",
    "* 24 * * *",
    "* * 0 * *",
    "* * 32 * *",
    "* * * 13 *",
    "* * * * 8",
    "*/0 * * * *",
    "1-5 * * * *",
    "a * * * *",
    "1,,2 * * * *",
    "-1 * * * *",
    "*/x * * * *",
  ]) {
    const r = parseCron(bad);
    assert.equal(r.ok, false, `«${bad}» должно быть ошибкой`);
    if (!r.ok) assert.ok(r.error.length > 0);
  }
});

test("правило: только четыре пары «когда → то»", () => {
  assert.equal(automationPairError("task.status", "start_role"), null);
  assert.equal(automationPairError("task.merged", "ready_task"), null);
  assert.equal(automationPairError("task.returned", "lead_split"), null);
  assert.equal(automationPairError("cron", "create_task"), null);
  assert.match(automationPairError("cron", "start_role") ?? "", /create_task/);

  const ok = CreateAutomationSchema.safeParse({ when: { kind: "task.returned" }, then: { kind: "lead_split" } });
  assert.ok(ok.success);
  assert.equal(ok.data.when.kind === "task.returned" && ok.data.when.times, 2, "по умолчанию — второй возврат");
  assert.equal(CreateAutomationSchema.safeParse({ when: { kind: "task.merged", task_id: "SPR-1-X-A" }, then: { kind: "lead_split" } }).success, false);
  assert.equal(CreateAutomationSchema.safeParse({ when: { kind: "cron", expr: "61 * * * *" }, then: { kind: "create_task", title: "x" } }).success, false);
  const c = CreateAutomationSchema.parse({ when: { kind: "cron", expr: "0 3 * * 1,3,5" }, then: { kind: "create_task", title: "Отчёт" } });
  assert.deepEqual(c.then, { kind: "create_task", title: "Отчёт", area: "ALL", name: "CRON", priority: "P2", draft: true }, "по умолчанию черновик");
  assert.equal(CreateAutomationSchema.safeParse({ when: { kind: "cron", expr: "* * * * *" }, then: { kind: "create_task", title: "x".repeat(301) } }).success, false);
  assert.equal(CreateAutomationSchema.safeParse({ when: { kind: "task.returned" }, then: { kind: "lead_split", note: "x".repeat(2001) } }).success, false);
  assert.equal(CreateAutomationSchema.safeParse({ when: { kind: "rule", expr: "x" }, then: { kind: "create_task", title: "x" } }).success, false);
  assert.ok(UpdateAutomationSchema.safeParse({}).success);
});
