import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, RoomMetricsSchema } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, addMessage, addProposal, createTopic, ensureProjectRoom, moveTopic, vote } from "../src/db/rooms.ts";
import { updateTask } from "../src/db/tasks.ts";
import { DbError } from "../src/db/tx.ts";
import { caseTask, onTaskMerged, retestCase, takeCase, triageCase } from "../src/rooms/case.ts";
import { durationStats, percentile } from "../src/rooms/metrics-calc.ts";
import { CSV_HEADER, hms, roomMetricsCsv } from "../src/rooms/metrics-csv.ts";
import { resolvePeriod, roomMetrics } from "../src/rooms/metrics.ts";

// Метрики чата команды (SPR-47-SERVER-ROOM_METRICS) на базе в памяти с подставным временем:
// три обращения (одно с возвратом, одно дубликат), одно обсуждение и обращение прошлого дня для сравнения.

const T = (min: number, day = "2026-12-01") =>
  `${day} ${String(10 + Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}:00`;
const NOW = new Date(2026, 11, 1, 18, 0, 0);
const DAY = { from: "2026-12-01", to: "2026-12-01" };

function setup(t: { after: (fn: () => void) => void }) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-11-30 09:00").id;
  const room = ensureProjectRoom(db, pid, "demo", "2026-11-30 09:00:00");
  const agentId = insertAgent(db, { name: "Аня", role: "worker", engine: "claude", allowed_commands: [] }).id;
  addMember(db, { room_id: room.id, kind: "agent", agent_id: agentId, role: "analyst" });
  addMember(db, { room_id: room.id, kind: "human", name: "Тимур", role: "tester" });
  const analyst = `agent:${agentId}`;
  const deps = { db, board };
  const merge = (id: string, sha: string, time: string) => {
    updateTask(db, pid, id, { status: "done" });
    board.markMerged(pid, id, sha, "main");
    onTaskMerged(db, pid, id, time);
  };
  /** Запуск с расходом cost (как пишет исполнитель: runs + usage). */
  const run = (taskId: string | null, cost: number, started: string, agent = agentId) => {
    const r = db
      .prepare("INSERT INTO runs (project_id, task_id, agent, agent_id, role, engine, started, status) VALUES (?, ?, 'Аня', ?, 'worker', 'claude', ?, 'ok')")
      .run(pid, taskId, agent, started);
    const id = Number(r.lastInsertRowid);
    db.prepare("INSERT INTO usage (run_id, status, cost_usd, model) VALUES (?, 'ok', ?, 'm')").run(id, cost);
    return id;
  };
  return { db, board, pid, room, analyst, agentId, deps, merge, run };
}

type S = ReturnType<typeof setup>;

/** Сценарий: BUG-1 исправлен с первого раза, BUG-2 с возвратом, BUG-3 дубликат BUG-1, T-4 обсуждение с «Доработать», BUG-5 — вчера. */
function scenario(s: S) {
  const { db, room, analyst, deps } = s;
  const c1 = createTopic(db, { room_id: room.id, kind: "case", title: "Не сохраняется профиль", author: "owner", severity: "high", time: T(0) });
  const c2 = createTopic(db, { room_id: room.id, kind: "case", title: "Кнопка «Выйти», \"не\" работает\nсовсем", author: "Тимур", time: T(0) });
  const c3 = createTopic(db, { room_id: room.id, kind: "case", title: "Профиль снова", author: "owner", time: T(0) });
  const d4 = createTopic(db, { room_id: room.id, kind: "discussion", title: "Как считать время", author: "owner", time: T(0) });

  takeCase(db, c3.id, analyst, T(5));
  takeCase(db, c1.id, analyst, T(10));
  triageCase(deps, c3.id, analyst, { result: "duplicate", of: c1.id }, T(15));
  takeCase(db, c2.id, analyst, T(20));
  const task1 = caseTask(deps, c1.id, analyst, { title: "Починить профиль" }, T(30)).task;
  const task2 = caseTask(deps, c2.id, analyst, { title: "Починить выход" }, T(60)).task;
  s.run(task1.id, 1.1, T(40));
  s.run(task1.id, 0.25, T(85)); // линза
  s.run(task2.id, 0.6, T(100));
  s.merge(task1.id, "aaaaaaaaaaaa", T(90));
  s.merge(task2.id, "bbbbbbbbbbbb", T(120));
  retestCase(deps, c1.id, "owner", { ok: true }, T(120));
  const fail = retestCase(deps, c2.id, "Тимур", { ok: false, what: "всё ещё не выходит" }, T(150));
  s.merge(fail.task!.id, "cccccccccccc", T(200));
  retestCase(deps, c2.id, "owner", { ok: true }, T(240));

  // обсуждение: ideas → converge → conclusion → «Доработать» → … → accepted
  moveTopic(db, d4.id, "ideas", "owner", T(10));
  addMessage(db, "owner", { room_id: room.id, topic_id: d4.id, text: "@аналитик что думаешь?", time: T(15) });
  const chatRun = s.run(null, 0.4, T(25));
  addMessage(db, analyst, { room_id: room.id, topic_id: d4.id, text: "Предлагаю календарное время", run_id: chatRun, time: T(25) });
  const p = addProposal(db, { topic_id: d4.id, author: analyst, title: "Календарное время", time: T(26) });
  vote(db, "owner", { proposal_id: p.id, value: 1, reason: null });
  moveTopic(db, d4.id, "converge", "owner", T(70));
  moveTopic(db, d4.id, "conclusion", "owner", T(100));
  moveTopic(db, d4.id, "ideas", "owner", T(110));
  moveTopic(db, d4.id, "converge", "owner", T(130));
  moveTopic(db, d4.id, "conclusion", "owner", T(140));
  moveTopic(db, d4.id, "accepted", "owner", T(160));

  // вчера: не баг за час
  const c5 = createTopic(db, { room_id: room.id, kind: "case", title: "Вчерашнее", author: "Тимур", time: T(0, "2026-11-30") });
  takeCase(db, c5.id, analyst, T(10, "2026-11-30"));
  triageCase(deps, c5.id, analyst, { result: "not_a_bug", reason: "так задумано" }, T(60, "2026-11-30"));
  return { c1, c2, c3, d4, c5 };
}

test("метрики: медианы шагов, возвраты, дубликат, время по статусам, обсуждение, цена и прошлый период", (t) => {
  const s = setup(t);
  scenario(s);
  const m = RoomMetricsSchema.parse(roomMetrics(s.db, s.room, { query: DAY, now: NOW, withCost: true }));

  assert.deepEqual(m.period, {
    from: "2026-12-01 00:00:00",
    to: "2026-12-02 00:00:00",
    prev_from: "2026-11-30 00:00:00",
    prev_to: "2026-12-01 00:00:00",
    now: "2026-12-01 18:00:00",
    working_hours: true,
    work_hours: { start: 9, end: 19, days: "12345" },
  });

  const c = m.cases;
  assert.equal(c.opened, 3);
  assert.equal(c.closed, 3);
  assert.deepEqual(c.closed_by, { fixed: 2, duplicate: 1, not_a_bug: 0 });
  assert.equal(c.open_now.total, 0);
  // сигнал → разбор: 10, 20, 5 мин
  assert.deepEqual(c.to_triage, { count: 3, median_s: 600, p90_s: 1080, mean_s: 700 });
  // → задача: 30 и 60 мин (дубликат до задачи не дошёл)
  assert.deepEqual(c.to_task, { count: 2, median_s: 2700, p90_s: 3420, mean_s: 2700 });
  // → перепроверка: первая — 90 и 120 мин
  assert.equal(c.to_retest.count, 2);
  assert.equal(c.to_retest.median_s, 6300);
  // → закрыто: 120, 240, 15 мин
  assert.deepEqual(c.to_closed, { count: 3, median_s: 7200, p90_s: 12960, mean_s: 7500 });
  assert.equal(c.active, 3);
  assert.equal(c.returns, 1);
  assert.equal(c.returns_share, 1 / 3);
  assert.equal(c.escalated, 0);
  assert.equal(c.reopened, 0);

  // время по статусам обращений внутри периода
  const st = (status: string) => m.stuck.by_status.find((x) => x.kind === "case" && x.status === status);
  assert.deepEqual(st("signal"), { kind: "case", status: "signal", topics: 3, total_s: 2100, median_s: 600 });
  assert.deepEqual(st("triage"), { kind: "case", status: "triage", topics: 3, total_s: 4200, median_s: 1200 });
  assert.deepEqual(st("fixing"), { kind: "case", status: "fixing", topics: 2, total_s: 10200, median_s: 5100 });
  assert.deepEqual(st("retest"), { kind: "case", status: "retest", topics: 2, total_s: 6000, median_s: 3000 });
  assert.equal(st("closed"), undefined);
  assert.deepEqual(m.stuck.waiting, []);

  const d = m.discussions;
  assert.equal(d.opened, 1);
  assert.equal(d.accepted, 1);
  assert.equal(d.dropped, 0);
  assert.deepEqual(d.to_conclusion, { count: 1, median_s: 6000, p90_s: 6000, mean_s: 6000 });
  assert.equal(d.proposals_per_topic, 1);
  assert.equal(d.rework_share, 0.5);
  const agentPart = d.participants.find((x) => x.key === s.analyst)!;
  assert.deepEqual({ ...agentPart }, { key: s.analyst, name: "Аня", kind: "agent", messages: 1, proposals: 1, votes: 0 });
  assert.deepEqual(d.by_kind, [
    { kind: "human", messages: 1, proposals: 0, votes: 1 },
    { kind: "agent", messages: 1, proposals: 1, votes: 0 },
  ]);

  // цена: задачи BUG-1 (1.10 + линза 0.25), BUG-2 0.60, ход агента в T-4 0.40
  const cost = m.cost!;
  assert.equal(cost.total, 2.35);
  assert.equal(cost.chat, 0.4);
  assert.equal(cost.tasks, 1.95);
  assert.deepEqual(
    [...cost.by_kind].sort((a, b) => a.kind.localeCompare(b.kind)),
    [
      { kind: "case", cost: 1.95 },
      { kind: "discussion", cost: 0.4 },
    ],
  );
  assert.deepEqual(
    cost.top.map((x) => [x.code, x.cost]),
    [
      ["BUG-1", 1.35],
      ["BUG-2", 0.6],
      ["T-4", 0.4],
    ],
  );

  // люди и агенты
  const who = (key: string) => m.people.find((x) => x.key === key)!;
  assert.equal(who(s.analyst).triages, 3);
  assert.equal(who(s.analyst).cost, 2.35);
  assert.deepEqual(who(s.analyst).reaction, { count: 1, median_s: 600, p90_s: 600, mean_s: 600 });
  assert.equal(who("owner").signals, 2);
  assert.equal(who("owner").retests_ok, 2);
  assert.equal(who("owner").cost, 0);
  assert.equal(who("Тимур").signals, 1);
  assert.equal(who("Тимур").retests_fail, 1);

  // главные числа с прошлым периодом: вчера одно обращение закрыто как «не баг» за час
  assert.deepEqual(m.headline.cases_opened, { was: 1, now: 3 });
  assert.deepEqual(m.headline.cases_closed, { was: 1, now: 3 });
  assert.deepEqual(m.headline.close_mean_s, { was: 3600, now: 7500 });
  assert.deepEqual(m.headline.returns, { was: 0, now: 1 });
  assert.deepEqual(m.headline.discussions_accepted, { was: 0, now: 1 });
  assert.deepEqual(m.headline.cost, { was: 0, now: 2.35 });
  const prev = RoomMetricsSchema.parse(roomMetrics(s.db, s.room, { query: { from: "2026-11-30", to: "2026-11-30" }, now: NOW, withCost: true }));
  assert.deepEqual(prev.cases.closed_by, { fixed: 0, duplicate: 0, not_a_bug: 1 });
});

test("метрики: без права на цену — cost null у периода, главных чисел и людей", (t) => {
  const s = setup(t);
  scenario(s);
  const m = roomMetrics(s.db, s.room, { query: DAY, now: NOW, withCost: false });
  assert.equal(m.cost, null);
  assert.equal(m.headline.cost, null);
  assert.ok(m.people.every((p) => p.cost === null));
});

test("метрики: сейчас дольше всего ждут — с тем, от кого ждут", (t) => {
  const s = setup(t);
  const a = createTopic(s.db, { room_id: s.room.id, kind: "case", title: "Висит", author: "Тимур", time: T(0) });
  const b = createTopic(s.db, { room_id: s.room.id, kind: "case", title: "Разбирают", author: "owner", time: T(0) });
  takeCase(s.db, b.id, s.analyst, T(30));
  triageCase(s.deps, b.id, s.analyst, { result: "need_info", question: "какой браузер?" }, T(60));
  createTopic(s.db, { room_id: s.room.id, kind: "discussion", title: "Идея", author: "owner", time: T(120) });
  const m = roomMetrics(s.db, s.room, { query: DAY, now: NOW, withCost: true });
  assert.deepEqual(
    m.stuck.waiting.map((w) => [w.code, w.status, w.waiting_s, w.waiting_for.kind, w.waiting_for.key]),
    [
      ["BUG-1", "signal", 8 * 3600, "role", "analyst"],
      ["BUG-2", "waiting", 7 * 3600, "person", "owner"],
      ["T-3", "open", 6 * 3600, "role", "moderator"],
    ],
  );
  assert.equal(m.stuck.waiting[0]!.topic_id, a.id);
  assert.equal(m.cases.open_now.total, 2);
  assert.deepEqual(
    [...m.cases.open_now.by_status].sort((x, y) => x.status.localeCompare(y.status)),
    [
      { status: "signal", count: 1 },
      { status: "waiting", count: 1 },
    ],
  );
});

/** База с подсчётом prepare: столько SQL-запросов делает расчёт. */
function counting(db: DatabaseSync): { db: DatabaseSync; count: () => number } {
  let n = 0;
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          n += 1;
          return target.prepare(sql);
        };
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return { db: proxy, count: () => n };
}

/** n обращений с ходом signal → triage → closed и сообщением со зовом. */
function bulk(s: S, n: number, offset = 0) {
  for (let i = 0; i < n; i++) {
    const c = createTopic(s.db, { room_id: s.room.id, kind: "case", title: `Сигнал ${offset + i}`, author: "Тимур", time: T(i % 300) });
    takeCase(s.db, c.id, s.analyst, T((i % 300) + 1));
    addMessage(s.db, "Тимур", { room_id: s.room.id, topic_id: c.id, text: "@аналитик посмотри", time: T((i % 300) + 2) });
    if (i % 2 === 0) triageCase(s.deps, c.id, s.analyst, { result: "not_a_bug", reason: "так задумано" }, T((i % 300) + 3));
  }
}

test("метрики и CSV: число SQL-запросов не зависит от числа тем", (t) => {
  const s = setup(t);
  bulk(s, 3);
  const small = counting(s.db);
  roomMetrics(small.db, s.room, { query: DAY, now: NOW, withCost: true });
  roomMetricsCsv(small.db, s.room, { query: DAY, now: NOW, withCost: true });
  bulk(s, 60, 3);
  const big = counting(s.db);
  roomMetrics(big.db, s.room, { query: DAY, now: NOW, withCost: true });
  roomMetricsCsv(big.db, s.room, { query: DAY, now: NOW, withCost: true });
  assert.ok(small.count() > 0);
  assert.equal(big.count(), small.count());
});

test("метрики: 1000 тем считаются быстрее 1 с процессорного времени", (t) => {
  const s = setup(t);
  bulk(s, 1000);
  roomMetrics(s.db, s.room, { query: DAY, now: NOW, withCost: true }); // прогрев
  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();
  const m = roomMetrics(s.db, s.room, { query: DAY, now: NOW, withCost: true });
  const cpu = process.cpuUsage(cpuStart);
  const wallMs = performance.now() - wallStart;
  const cpuMs = (cpu.user + cpu.system) / 1000;
  assert.equal(m.cases.opened, 1000);
  assert.equal(m.cases.closed, 500);
  assert.equal(m.cases.open_now.total, 500);
  // мерим процессорное время процесса, а не стенные часы: при параллельном npm test стенка растёт от вытеснения ОС;
  // обычный прогон — 10–30 мс CPU, запас 1 с ловит регрессию сложности, но не флаки под нагрузкой
  assert.ok(cpuMs < 1000, `расчёт занял ${Math.round(cpuMs)} мс CPU (стенка ${Math.round(wallMs)} мс)`);
  t.diagnostic(`1000 тем: CPU ${Math.round(cpuMs)} мс, стенка ${Math.round(wallMs)} мс`);
});

test("CSV: заголовок, BOM, экранирование кавычек и переводов строк, цена только владельцу", (t) => {
  const s = setup(t);
  scenario(s);
  const csv = roomMetricsCsv(s.db, s.room, { query: DAY, now: NOW, withCost: true });
  assert.ok(csv.startsWith("﻿"));
  const lines = csv.slice(1).split("\r\n");
  assert.equal(lines[0], [...CSV_HEADER.slice(0, 7), "рабочее время по статусам (пн–пт 9–19)", ...CSV_HEADER.slice(8)].join(","));
  // четыре темы дня; вчерашняя закрыта до периода — не в выгрузке
  assert.ok(csv.includes("BUG-1,case,Не сохраняется профиль,closed,Владелец,2026-12-01 10:00:00,2026-12-01 12:00:00,"));
  assert.ok(csv.includes('BUG-2,case,"Кнопка «Выйти», ""не"" работает\nсовсем",closed,Тимур,'));
  assert.ok(!csv.includes("Вчерашнее"));
  assert.ok(csv.includes("signal 0:10:00; triage 0:20:00; fixing 1:00:00; retest 0:30:00,0,1.3500\r\n"));
  assert.ok(csv.includes(",1,0.6000\r\n")); // BUG-2: одна попытка
  const hidden = roomMetricsCsv(s.db, s.room, { query: DAY, now: NOW, withCost: false });
  assert.ok(hidden.includes("retest 0:30:00,0,\r\n"));
});

test("период: по умолчанию 7 дней до сейчас, неверный — invalid", () => {
  const p = resolvePeriod({}, NOW);
  assert.equal(p.cur.to, "2026-12-01 18:00:01");
  assert.equal(p.cur.from, "2026-11-24 18:00:01");
  assert.equal(p.prev.from, "2026-11-17 18:00:01");
  const bad = (q: { from?: string; to?: string }) => assert.throws(() => resolvePeriod(q, NOW), (e) => e instanceof DbError && e.code === "invalid");
  bad({ from: "2026-12-02", to: "2026-12-01" });
  bad({ from: "2024-01-01", to: "2026-12-01" });
});

test("счёт: процентили, длительности, ч:мм:сс", () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2.5);
  assert.deepEqual(durationStats([]), { count: 0, median_s: null, p90_s: null, mean_s: null });
  assert.equal(hms(3725), "1:02:05");
  assert.equal(hms(90000), "25:00:00");
});
