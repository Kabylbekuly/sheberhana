import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, HomeSchema } from "@sheberhana/shared";
import type { Runner } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { addEvent } from "../src/db/tasks.ts";
import { buildHome } from "../src/overview/home.ts";

// Подготовленная история на часах: сегодня 2026-11-26 12:00, вчера 25-е.

const NOW = new Date(2026, 10, 26, 12, 0);
const SONNET = "claude-sonnet-5-5";
const FABLE = "claude-fable-5-2";
const guards = { isClean: async () => true, check: async () => ({ ok: true, skipped: true, output: "" }) };

function world() {
  const db = openDb(":memory:");
  const mk = (name: string) => insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/sheber-home-${name}` }), "2026-11-01 09:00");
  const alpha = mk("alpha");
  const beta = mk("beta");
  let clock = "2026-11-01 09:00";
  const board = createBoard({ db, bus: new EventBus(), now: () => clock });
  const at = (t: string) => {
    clock = t;
  };
  const create = (pid: number, id: string) => board.create(pid, { id, title: `Задача ${id}`, priority: "P2" });
  const run = (pid: number, taskId: string | null, started: string, o: { agent_id?: number; model: string; cost?: number; tokens?: number; running?: boolean }) => {
    const r = insertRun(db, {
      project_id: pid,
      task_id: taskId,
      agent: "dev",
      ...(o.agent_id !== undefined ? { agent_id: o.agent_id } : {}),
      role: "worker",
      engine: "claude",
      model: o.model,
      started,
    });
    if (!o.running) finishRun(db, r.id, { finished: started, status: "ok", exit_code: 0, seconds: 10 });
    if (o.cost !== undefined) {
      insertUsage(db, { run_id: r.id, status: "ok", turns: 1, input: o.tokens ?? 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: o.cost, model: o.model });
    }
  };
  /** Задача от создания до слияния: взятие, закрытие и слияние в заданное время. */
  const merged = async (pid: number, id: string, o: { created: string; take: string; done: string; merge: string; agent_id?: number; model?: string; cost?: number }) => {
    at(o.created);
    create(pid, id);
    at(o.take);
    board.take(pid, id, "dev-1");
    run(pid, id, o.take + ":00", { ...(o.agent_id !== undefined ? { agent_id: o.agent_id } : {}), model: o.model ?? SONNET, ...(o.cost !== undefined ? { cost: o.cost } : {}) });
    at(o.done);
    await board.done(pid, id, { force: true, review: false, guards });
    at(o.merge);
    board.markMerged(pid, id, "abc", "main");
  };
  return { db, alpha, beta, board, at, create, run, merged };
}

const runner = (project_id: number, name: string, task_id: string | null, extra: Partial<Runner> = {}): Runner => ({
  project_id,
  name,
  task_id,
  alive: true,
  idle: false,
  since: "2026-11-26 09:10:00",
  ...extra,
});

async function history() {
  const w = world();
  const role = getRoleByKey(w.db, "backend") ?? getRoleByKey(w.db, "techlead")!;
  const agent = insertAgent(w.db, { name: "be-fable", role: "worker", engine: "claude", model: FABLE, allowed_commands: [], role_id: role.id });
  // 20-е: давно, но в окне 14 суток; 12-е — за его пределами
  await w.merged(w.alpha.id, "SPR-1-X-OLD", { created: "2026-11-20 09:00", take: "2026-11-20 09:00", done: "2026-11-20 09:30", merge: "2026-11-20 10:00", agent_id: agent.id, model: FABLE, cost: 3 });
  await w.merged(w.alpha.id, "SPR-1-X-FAR", { created: "2026-11-12 09:00", take: "2026-11-12 09:00", done: "2026-11-12 09:30", merge: "2026-11-12 10:00", cost: 9 });
  // вчера: слита (50 минут от взятия), одна возвращена проверяющим, одна на паузе
  await w.merged(w.alpha.id, "SPR-2-X-YEST", { created: "2026-11-25 09:00", take: "2026-11-25 10:10", done: "2026-11-25 10:40", merge: "2026-11-25 11:00", agent_id: agent.id, model: FABLE, cost: 2 });
  await w.merged(w.beta.id, "SPR-2-X-BETA", { created: "2026-11-25 09:00", take: "2026-11-25 09:30", done: "2026-11-25 09:40", merge: "2026-11-25 10:30", model: SONNET, cost: 1 });
  w.at("2026-11-25 15:00");
  w.create(w.alpha.id, "SPR-3-X-RET");
  addEvent(w.db, w.alpha.id, "SPR-3-X-RET", "2026-11-25 15:30", "rev", "возврат", "reject");
  addEvent(w.db, w.alpha.id, "SPR-3-X-RET", "2026-11-25 16:00", "dev", "пауза", "hold");
  // сегодня
  w.at("2026-11-26 09:00");
  w.create(w.alpha.id, "SPR-4-X-LIVE");
  w.create(w.alpha.id, "SPR-4-X-NEW");
  w.create(w.beta.id, "SPR-4-X-BETA");
  w.at("2026-11-26 09:10");
  w.board.take(w.alpha.id, "SPR-4-X-LIVE", "dev-1");
  addEvent(w.db, w.alpha.id, "SPR-4-X-LIVE", "2026-11-26 09:20", "dev-1", "пауза", "hold");
  w.run(w.alpha.id, "SPR-4-X-LIVE", "2026-11-26 09:10:00", { agent_id: agent.id, model: FABLE, cost: 0.5, tokens: 100, running: true });
  w.board.take(w.beta.id, "SPR-4-X-BETA", "dev-2");
  w.run(w.beta.id, "SPR-4-X-BETA", "2026-11-26 09:11:00", { model: SONNET, running: true });
  return { ...w, agent, role };
}

test("сегодня и вчера: счётчики событий", async () => {
  const w = await history();
  const h = buildHome(w.db, { runners: [], now: NOW });
  assert.equal(h.date, "2026-11-26");
  assert.deepEqual(h.today, { created: 3, taken: 2, merged: 0, held: 1, returned: 0 });
  // вчера до 12:00: события после 12:00 (создание, возврат, пауза в 15:00–16:00) не считаются
  assert.deepEqual(h.yesterday, { created: 2, taken: 2, merged: 2, held: 0, returned: 0 });
  assert.deepEqual(h.yesterday_full, { created: 3, taken: 2, merged: 2, held: 1, returned: 1 });
});

test("старые события без вида считаются по тексту; у остальных текст не нужен", async () => {
  const w = await history();
  const before = buildHome(w.db, { runners: [], now: NOW }).today;
  const old = w.db.prepare("INSERT INTO task_events (project_id, task_id, time, who, text, kind) VALUES (?, ?, ?, ?, ?, ?)");
  old.run(w.alpha.id, "SPR-3-X-RET", "2026-11-26 10:00", "rev", "ВОЗВРАЩЕНА С ПРОВЕРКИ: тесты", "");
  old.run(w.alpha.id, "SPR-3-X-RET", "2026-11-26 10:05", "dev", "HOLD: вопрос", "");
  // вид записан (kind NOT NULL; у старых — пустой) — текст не читается: «HOLD:» в тексте с видом note не пауза
  old.run(w.alpha.id, "SPR-3-X-RET", "2026-11-26 10:10", "dev", "HOLD: только текст", "note");
  const h = buildHome(w.db, { runners: [], now: NOW });
  assert.deepEqual(h.today, { ...before, returned: before.returned + 1, held: before.held + 1 });
});

test("в 10:00 вчера считается до 10:00, граница включительно", async () => {
  const w = await history();
  const h = buildHome(w.db, { runners: [], now: new Date(2026, 10, 26, 10, 0) });
  // до 10:00: два создания в 09:00 и взятие beta в 09:30; слияние beta в 10:30 уже позже
  assert.deepEqual(h.yesterday, { created: 2, taken: 1, merged: 0, held: 0, returned: 0 });
  assert.equal(h.yesterday_full!.merged, 2);
  const at1030 = buildHome(w.db, { runners: [], now: new Date(2026, 10, 26, 10, 30) });
  assert.equal(at1030.yesterday.merged, 1);
});

test("14 точек подряд, пустые дни — нули, расход по дням", async () => {
  const w = await history();
  const h = buildHome(w.db, { runners: [], now: NOW });
  assert.equal(h.days.length, 14);
  assert.equal(h.days[0]!.date, "2026-11-13");
  assert.equal(h.days[13]!.date, "2026-11-26");
  for (let i = 1; i < 14; i++) {
    const prev = new Date(h.days[i - 1]!.date + "T12:00:00Z").getTime();
    assert.equal(new Date(h.days[i]!.date + "T12:00:00Z").getTime() - prev, 86_400_000);
  }
  const by = (d: string) => h.days.find((x) => x.date === d)!;
  assert.deepEqual(by("2026-11-15"), { date: "2026-11-15", merged: 0, returned: 0, avg_minutes: 0, cost_usd: 0 });
  assert.deepEqual(by("2026-11-20"), { date: "2026-11-20", merged: 1, returned: 0, avg_minutes: 60, cost_usd: 3 });
  // вчера: 50 минут и 60 минут → 55
  assert.deepEqual(by("2026-11-25"), { date: "2026-11-25", merged: 2, returned: 1, avg_minutes: 55, cost_usd: 3 });
  assert.equal(by("2026-11-26").cost_usd, 0.5);
  // за пределом окна расход не считается
  assert.equal(h.usage_14d.cost_usd, 6.5);
  assert.deepEqual(h.usage_today, { cost_usd: 0.5, tokens: 100 });
  assert.equal(HomeSchema.safeParse(h).success, true);
});

test("пустая база: 14 нулевых дней", () => {
  const db = openDb(":memory:");
  const h = buildHome(db, { runners: [], now: NOW });
  assert.equal(h.days.length, 14);
  assert.ok(h.days.every((d) => d.merged === 0 && d.cost_usd === 0));
  assert.deepEqual(h.live, []);
  assert.deepEqual(h.top_agents, []);
});

test("живые исполнители: «роль · модель» с агентом и имя · модель без него", async () => {
  const w = await history();
  const runners = [
    runner(w.alpha.id, "dev-1", "SPR-4-X-LIVE"),
    runner(w.beta.id, "dev-2", "SPR-4-X-BETA", { since: "2026-11-26 09:11:00" }),
    runner(w.beta.id, "dead", null, { alive: false }),
  ];
  const h = buildHome(w.db, { runners, now: NOW });
  assert.equal(h.live.length, 2);
  const [a, b] = h.live as [(typeof h.live)[number], (typeof h.live)[number]];
  assert.equal(a.runner, "dev-1");
  assert.equal(a.label, `${w.role.title} · Fable`);
  assert.equal(a.agent_id, w.agent.id);
  assert.equal(a.project_name, "alpha");
  assert.equal(a.task_title, "Задача SPR-4-X-LIVE");
  assert.equal(a.since, "2026-11-26 09:10:00");
  assert.equal(b.label, "dev-2 · Sonnet");
  assert.equal(b.agent_id, null);
  assert.equal(b.role, null);
  // вид прав берётся у исполнителя, если он известен
  const withRole = buildHome(w.db, { runners: [runner(w.beta.id, "dev-2", "SPR-4-X-BETA", { role: "reviewer" })], now: NOW });
  assert.equal(withRole.live[0]!.role, "reviewer");
});

test("топ агентов: слитые за 30 дней, агенты раньше моделей при равенстве", async () => {
  const w = await history();
  const h = buildHome(w.db, { runners: [], now: NOW });
  assert.ok(h.top_agents.length >= 2 && h.top_agents.length <= 5);
  assert.equal(h.top_agents[0]!.agent_id, w.agent.id);
  assert.equal(h.top_agents[0]!.label, `${w.role.title} · Fable`);
  assert.equal(h.top_agents[0]!.merged, 2, "задачи 20-го и 25-го");
  assert.equal(h.top_agents[0]!.first_time_pct, 100);
  assert.ok(h.top_agents.every((r) => r.merged >= 1));
  const model = h.top_agents.find((r) => r.agent_id === null)!;
  assert.equal(model.label, "Sonnet (без агента)");
});

test("фильтр по проекту: счётчики, дни, живые, расход", async () => {
  const w = await history();
  const runners = [runner(w.alpha.id, "dev-1", "SPR-4-X-LIVE"), runner(w.beta.id, "dev-2", "SPR-4-X-BETA")];
  const h = buildHome(w.db, { project: w.beta.id, runners, now: NOW });
  assert.equal(h.project_id, w.beta.id);
  assert.deepEqual(h.today, { created: 1, taken: 1, merged: 0, held: 0, returned: 0 });
  assert.deepEqual(h.yesterday, { created: 1, taken: 1, merged: 1, held: 0, returned: 0 });
  assert.equal(h.days.length, 14);
  assert.equal(h.days.find((d) => d.date === "2026-11-25")!.avg_minutes, 60);
  assert.deepEqual(h.live.map((l) => l.runner), ["dev-2"]);
  assert.equal(h.usage_14d.cost_usd, 1);
});
