import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, RoomMetricsSchema } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, addMessage, createTopic, ensureProjectRoom } from "../src/db/rooms.ts";
import { takeCase, triageCase } from "../src/rooms/case.ts";
import { csvHeader, roomMetricsCsv, workHoursText } from "../src/rooms/metrics-csv.ts";
import { roomMetrics } from "../src/rooms/metrics.ts";
import { DEFAULT_REMINDER_SETTINGS, addWorkHours, setReminderSettings, workSecondsBetween } from "../src/rooms/reminders-time.ts";
import type { ReminderSettings } from "../src/rooms/reminders-time.ts";

// Метрики чата в рабочих часах комнаты (SPR-50-SERVER-METRICS_WORK_HOURS): те же часы, что у напоминаний.
// 27.11.2026 — пятница, 30.11.2026 — понедельник.

const FRI = "2026-11-27";
const MON = "2026-11-30";
const NOW = new Date(2026, 10, 30, 12, 0, 0);
const PERIOD = { from: FRI, to: MON };
const H = 3600;

function setup(t: { after: (fn: () => void) => void }) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const board = createBoard({ db, bus: new EventBus() });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-11-20 09:00").id;
  const room = ensureProjectRoom(db, pid, "demo", "2026-11-20 09:00:00");
  const agentId = insertAgent(db, { name: "Аня", role: "worker", engine: "claude", allowed_commands: [] }).id;
  addMember(db, { room_id: room.id, kind: "agent", agent_id: agentId, role: "analyst" });
  const analyst = `agent:${agentId}`;
  const deps = { db, board };
  // BUG-1: пт 18:00 → разбор пн 10:00 → закрыто «не баг» пн 11:00
  const c1 = createTopic(db, { room_id: room.id, kind: "case", title: "Пятничный", author: "owner", time: `${FRI} 18:00:00` });
  takeCase(db, c1.id, analyst, `${MON} 10:00:00`);
  triageCase(deps, c1.id, analyst, { result: "not_a_bug", reason: "так задумано" }, `${MON} 11:00:00`);
  // BUG-2: пт 18:30, висит в сигнале; зов аналитика пт 18:40, ответ пн 09:20
  const c2 = createTopic(db, { room_id: room.id, kind: "case", title: "Висит", author: "owner", time: `${FRI} 18:30:00` });
  addMessage(db, "owner", { room_id: room.id, topic_id: c2.id, text: "@аналитик посмотри", time: `${FRI} 18:40:00` });
  addMessage(db, analyst, { room_id: room.id, topic_id: c2.id, text: "смотрю", time: `${MON} 09:20:00` });
  return { db, room, analyst };
}

test("метрики: обращение пт 18:00 → пн 10:00 — 2 рабочих часа реакции при часах 9–19", (t) => {
  const s = setup(t);
  const m = RoomMetricsSchema.parse(roomMetrics(s.db, s.room, { query: PERIOD, now: NOW, withCost: true }));
  assert.equal(m.period.working_hours, true);
  assert.deepEqual(m.period.work_hours, { start: 9, end: 19, days: "12345" });
  // календарно было бы 64 ч; рабочих — пт 18–19 и пн 9–10
  assert.deepEqual(m.cases.to_triage, { count: 1, median_s: 2 * H, p90_s: 2 * H, mean_s: 2 * H });
  assert.deepEqual(m.cases.to_closed, { count: 1, median_s: 3 * H, p90_s: 3 * H, mean_s: 3 * H });
  assert.deepEqual(m.headline.close_mean_s, { was: null, now: 3 * H });
  // ожидание: BUG-2 в сигнале с пт 18:30 до пн 12:00 — 0,5 ч + 3 ч
  assert.deepEqual(
    m.stuck.waiting.map((w) => [w.code, w.waiting_s]),
    [["BUG-2", 3.5 * H]],
  );
  // время по статусам внутри периода: сигнал 2 ч и 3,5 ч, разбор 1 ч
  const st = (status: string) => m.stuck.by_status.find((x) => x.kind === "case" && x.status === status);
  assert.deepEqual(st("signal"), { kind: "case", status: "signal", topics: 2, total_s: 5.5 * H, median_s: 2.75 * H });
  assert.deepEqual(st("triage"), { kind: "case", status: "triage", topics: 1, total_s: 1 * H, median_s: 1 * H });
  // реакция на зов: пт 18:40 → пн 09:20 — 20 мин + 20 мин
  const who = m.people.find((p) => p.key === s.analyst)!;
  assert.deepEqual(who.reaction, { count: 1, median_s: 2400, p90_s: 2400, mean_s: 2400 });
});

test("метрики: комната со своими рабочими часами считается по ним и отдаёт их", (t) => {
  const s = setup(t);
  setReminderSettings(s.db, s.room.id, { ...DEFAULT_REMINDER_SETTINGS, work_start: 8, work_end: 20, work_days: "123456" }, "2026-11-20 09:00:00");
  const m = RoomMetricsSchema.parse(roomMetrics(s.db, s.room, { query: PERIOD, now: NOW, withCost: false }));
  assert.equal(m.period.working_hours, true);
  assert.deepEqual(m.period.work_hours, { start: 8, end: 20, days: "123456" });
  // пт 18–20, сб 8–20, пн 8–10
  assert.equal(m.cases.to_triage.median_s, 16 * H);
  // пт 18:30–20, сб 12 ч, пн 8–12
  assert.equal(m.stuck.waiting[0]!.waiting_s, 17.5 * H);
  // зов пт 18:40 → пн 09:20: 1 ч 20 мин + 12 ч + 1 ч 20 мин
  assert.equal(m.people.find((p) => p.key === s.analyst)!.reaction.median_s, 14 * H + 40 * 60);
});

test("CSV: колонка времени — рабочая, с часами комнаты в заголовке", (t) => {
  const s = setup(t);
  const csv = roomMetricsCsv(s.db, s.room, { query: PERIOD, now: NOW, withCost: false });
  const lines = csv.slice(1).split("\r\n");
  assert.equal(lines[0], "код,вид,заголовок,статус,автор,открыта,закрыта,рабочее время по статусам (пн–пт 9–19),попытки,цена $");
  // открыта/закрыта — календарные моменты, время по статусам — рабочее
  assert.ok(csv.includes(`BUG-1,case,Пятничный,closed,Владелец,${FRI} 18:00:00,${MON} 11:00:00,signal 2:00:00; triage 1:00:00,0,\r\n`), csv);
  assert.ok(csv.includes(",signal 3:30:00,0,\r\n"), csv);

  setReminderSettings(s.db, s.room.id, { ...DEFAULT_REMINDER_SETTINGS, work_start: 8, work_end: 20, work_days: "123456" }, "2026-11-20 09:00:00");
  const own = roomMetricsCsv(s.db, s.room, { query: PERIOD, now: NOW, withCost: false });
  assert.ok(own.slice(1).startsWith("код,вид,заголовок,статус,автор,открыта,закрыта,рабочее время по статусам (пн–сб 8–20),попытки,цена $\r\n"));
  assert.ok(own.includes(",signal 16:00:00; triage 1:00:00,0,\r\n"), own);
});

test("подпись рабочих часов: диапазоны дней, отдельные дни, круглые сутки", () => {
  const h = (work_days: string, work_start = 9, work_end = 19) => workHoursText({ work_days, work_start, work_end });
  assert.equal(h("12345"), "пн–пт 9–19");
  assert.equal(h("135", 8, 20), "пн, ср, пт 8–20");
  assert.equal(h("67"), "сб, вс 9–19");
  assert.equal(h("7654321", 0, 24), "пн–вс 0–24");
  assert.equal(h("12357"), "пн–ср, пт, вс 9–19");
  assert.equal(csvHeader({ work_days: "12345", work_start: 9, work_end: 19 })[7], "рабочее время по статусам (пн–пт 9–19)");
});

test("рабочие секунды: внутри дня, до начала, после конца, выходные, обратный порядок, кривая строка", () => {
  const s = DEFAULT_REMINDER_SETTINGS;
  assert.equal(workSecondsBetween(s, `${MON} 10:00:00`, `${MON} 10:30:15`), 1815);
  assert.equal(workSecondsBetween(s, `${MON} 07:00:00`, `${MON} 10:00:00`), H);
  assert.equal(workSecondsBetween(s, `${MON} 19:00:00`, `${MON} 23:00:00`), 0);
  assert.equal(workSecondsBetween(s, "2026-11-28 10:00:00", "2026-11-29 18:00:00"), 0);
  assert.equal(workSecondsBetween(s, `${MON} 12:00:00`, `${MON} 10:00:00`), 0);
  assert.equal(workSecondsBetween(s, "вчера", `${MON} 10:00:00`), 0);
  // обратно к addWorkHours: 13 рабочих часов от пт 18:00
  assert.equal(workSecondsBetween(s, `${FRI} 18:00:00`, addWorkHours(s, `${FRI} 18:00:00`, 13)), 13 * H);
});

test("рабочие секунды: целые недели одним шагом совпадают с подневным счётом", () => {
  const cases: [ReminderSettings, string, string][] = [
    [DEFAULT_REMINDER_SETTINGS, "2026-11-02 12:00:00", "2026-11-30 12:00:00"],
    [DEFAULT_REMINDER_SETTINGS, "2026-10-14 18:30:00", "2026-11-30 09:45:00"],
    [{ ...DEFAULT_REMINDER_SETTINGS, work_days: "11" }, "2026-11-02 00:00:00", "2026-11-30 00:00:00"],
    [{ ...DEFAULT_REMINDER_SETTINGS, work_start: 0, work_end: 24, work_days: "1234567" }, "2026-11-07 22:00:00", "2026-11-29 02:00:00"],
  ];
  for (const [s, a, b] of cases) {
    let byDay = 0;
    let cur = a;
    for (let d = new Date(Number(a.slice(0, 4)), Number(a.slice(5, 7)) - 1, Number(a.slice(8, 10))); ; ) {
      d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
      const next = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} 00:00:00`;
      if (next >= b) break;
      byDay += workSecondsBetween(s, cur, next);
      cur = next;
    }
    byDay += workSecondsBetween(s, cur, b);
    assert.equal(workSecondsBetween(s, a, b), byDay, `${s.work_days} ${a} → ${b}`);
  }
  // 4 недели по 50 ч; только понедельники (повтор цифры не удваивает) — 4 × 10 ч; круглые сутки — 2 ч + 21 день (8–28.11) + 2 ч
  assert.equal(workSecondsBetween(DEFAULT_REMINDER_SETTINGS, "2026-11-02 12:00:00", "2026-11-30 12:00:00"), 200 * H);
  assert.equal(workSecondsBetween({ ...DEFAULT_REMINDER_SETTINGS, work_days: "11" }, "2026-11-02 00:00:00", "2026-11-30 00:00:00"), 40 * H);
  assert.equal(
    workSecondsBetween({ ...DEFAULT_REMINDER_SETTINGS, work_start: 0, work_end: 24, work_days: "1234567" }, "2026-11-07 22:00:00", "2026-11-29 02:00:00"),
    (2 + 21 * 24 + 2) * H,
  );
});
