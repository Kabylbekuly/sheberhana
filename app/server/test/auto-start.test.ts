import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { ApiErrorSchema, CreateProjectSchema, CreateTaskSchema, StartTaskResultSchema } from "@sheberhana/shared";
import type { Runner, Task, Usage } from "@sheberhana/shared";
import { nowSecond } from "../src/core/time.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { registerProjects } from "../src/api/projects.ts";
import { openDb } from "../src/db/index.ts";
import { autoplayUntilKey, getProject, insertProject, updateProject } from "../src/db/projects.ts";
import { getSetting, setSetting } from "../src/db/settings.ts";
import { getTaskDetail } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerTasks } from "../src/api/tasks.ts";
import { AUTO_START_EMPTY_SCOPE, createAutoStart } from "../src/runner/autostart.ts";
import { holdEngine } from "../src/runner/capacity.ts";
import { insertAgent } from "../src/db/agents.ts";
import { setLimitHit } from "../src/db/quota.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter } from "../src/engines/types.ts";

// Пул подменён: учитываем, кого запустили и с каким отбором задач; живой исполнитель — пока не взял задачу.
function fakePool() {
  const runners: Runner[] = [];
  const calls: { pid: number; only: (t: Task) => boolean; prefix?: string }[] = [];
  const kickers = new Set<(pid: number) => void>();
  return {
    calls,
    runners,
    onKick(fn: (pid: number) => void) {
      kickers.add(fn);
      return () => kickers.delete(fn);
    },
    kickProject(pid: number) {
      for (const fn of kickers) fn(pid);
    },
    list(pid: number): Runner[] {
      return runners.filter((r) => r.project_id === pid);
    },
    startOnly(pid: number, req: { only: (t: Task) => boolean; prefix?: string }) {
      const name = `${req.prefix ?? "day"}-${calls.length + 1}`;
      calls.push({ pid, only: req.only, ...(req.prefix ? { prefix: req.prefix } : {}) });
      runners.push({ project_id: pid, name, task_id: null, alive: true, idle: false, since: "2026-11-27 10:00:00" });
      return { name, finished: Promise.resolve("") };
    },
  };
}

// Автоплей подписан на onEngineFree (глобальный Set в capacity.ts): снимаем подписку после каждого теста,
// даже если assert упал до явного dispose — иначе освобождения сессий в следующих тестах будят чужой автоплей.
const live = new Set<{ dispose(): void }>();
afterEach(() => {
  for (const a of live) a.dispose();
  live.clear();
});

function setup(
  opts: {
    autoStart?: boolean;
    maxRunners?: number;
    prepare?: (make: (id: string, scope: string[], extra?: Record<string, unknown>) => unknown) => void;
    /** Допуск по памяти и процессору (подмена pool.admit); нет — допуск всегда проходит. */
    admit?: () => string | null;
    retryMs?: number;
    /** Часы автоплея (срок auto_start); нет — настоящие. */
    now?: () => Date;
    /** Срок автоплея ISO UTC, записанный до создания сервиса (как после рестарта). */
    until?: string;
  } = {},
) {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/sheber-auto-start-test" }), "2026-11-27 10:00");
  if (opts.autoStart) updateProject(db, p.id, { auto_start: true });
  if (opts.until) setSetting(db, autoplayUntilKey(p.id), opts.until);
  if (opts.maxRunners !== undefined) updateProject(db, p.id, { max_runners: opts.maxRunners });
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pool = { ...fakePool(), ...(opts.admit ? { admit: opts.admit } : {}) };
  const make = (id: string, scope: string[], extra: Record<string, unknown> = {}) =>
    board.create(p.id, CreateTaskSchema.parse({ id, title: "Задача", scope, ...extra }));
  // задачи, созданные до запуска сервиса: автоплей подписывается позже (как при старте)
  opts.prepare?.(make);
  const auto = createAutoStart({ db, bus, board, pool, ...(opts.retryMs !== undefined ? { retryMs: opts.retryMs } : {}), ...(opts.now ? { now: opts.now } : {}) });
  live.add(auto);
  return { db, bus, board, pool, auto, pid: p.id, make };
}

const exitEvent = (pid: number, name: string, reason: string) =>
  ({ type: "runner.state", project_id: pid, name, task_id: null, alive: false, idle: false, reason }) as const;

const A = "SPR-1-SERVER-ALPHA";
const B = "SPR-1-SERVER-BETA";

test("auto_start выключен (по умолчанию): задача с scope никого не запускает", () => {
  const s = setup();
  s.make(A, ["src/a.ts"]);
  assert.equal(s.pool.calls.length, 0);
});

test("auto_start включён: создание задачи с scope запускает одного исполнителя на доступные задачи", () => {
  const s = setup({ autoStart: true });
  s.make(A, ["src/a.ts"]);
  assert.equal(s.pool.calls.length, 1);
  const { only, prefix } = s.pool.calls[0]!;
  assert.equal(prefix, "auto");
  assert.equal(only({ id: A, scope: ["src/a.ts"] } as Task), true);
  assert.equal(only({ id: B, scope: ["src/b.ts"] } as Task), true, "безымянный отбор берёт любую разрешённую задачу");
  assert.equal(only({ id: "x", scope: [] } as unknown as Task), false, "пустой scope не берём");
  s.auto.dispose();
});

test("auto_start включён: задача с пустым scope не запускает исполнителя и пишет причину в журнал", () => {
  const s = setup({ autoStart: true });
  s.make(A, []);
  assert.equal(s.pool.calls.length, 0);
  const events = getTaskDetail(s.db, s.pid, A)!.events;
  assert.ok(
    events.some((e) => e.text === AUTO_START_EMPTY_SCOPE && e.who === "sheber"),
    `нет записи «не запущена: пустой scope» в журнале: ${JSON.stringify(events.map((e) => e.text))}`,
  );
  s.auto.dispose();
});

test("auto_start включён: предел max_runners — второго исполнителя не запускаем", () => {
  const s = setup({ autoStart: true, maxRunners: 1 });
  s.pool.runners.push({ project_id: s.pid, name: "dev-1", task_id: "SPR-1-SERVER-OLD", alive: true, idle: false, since: "x" });
  s.make(A, ["src/a.ts"]);
  assert.equal(s.pool.calls.length, 0);
  s.auto.dispose();
});

test("auto_start включён: свободный исполнитель уже есть — задачи хватает ему, второго не берём", () => {
  const s = setup({ autoStart: true, maxRunners: 3 });
  s.pool.runners.push({ project_id: s.pid, name: "dev-1", task_id: null, alive: true, idle: true, since: "x" });
  s.make(A, ["src/a.ts"]);
  assert.equal(s.pool.calls.length, 0);
  s.make(B, ["src/b.ts"]);
  assert.equal(s.pool.calls.length, 1, "две доступные задачи при одном свободном исполнителе — запускаем одного");
  s.auto.dispose();
});

test("auto_start включён: снятие черновика (ready) тоже запускает исполнителя", () => {
  const s = setup({ autoStart: true });
  s.make(A, ["src/a.ts"], { draft: true });
  assert.equal(s.pool.calls.length, 0, "черновик не запускаем");
  s.board.ready(s.pid, [A]);
  assert.equal(s.pool.calls.length, 1);
  s.auto.dispose();
});

test("auto_start включён: снятие с паузы (resume) тоже запускает исполнителя", () => {
  const s = setup({ autoStart: true });
  s.make(A, ["src/a.ts"], { draft: true });
  s.board.hold(s.pid, A, "жду решения");
  assert.equal(s.pool.calls.length, 0);
  s.board.resume(s.pid, A);
  assert.equal(s.pool.calls.length, 1);
  s.auto.dispose();
});

test("auto_start включён: задача с невлитой зависимостью не запускает исполнителя", () => {
  const s = setup({ autoStart: true });
  s.make(A, ["src/a.ts"], { draft: true });
  s.make(B, ["src/b.ts"], { depends_on: [A] });
  assert.equal(s.pool.calls.length, 0, "A ещё черновик — B ждёт, брать нечего");
  s.auto.dispose();
});

test("после dispose подписки нет: создание задачи не запускает исполнителя", () => {
  const s = setup({ autoStart: true });
  s.auto.dispose();
  s.make(A, ["src/a.ts"]);
  assert.equal(s.pool.calls.length, 0);
});

test("startTask: запускает исполнителя, который берёт именно эту задачу", () => {
  const s = setup();
  s.make(A, ["src/a.ts"]);
  s.make(B, ["src/b.ts"]);
  const r = s.auto.startTask(s.pid, B);
  assert.equal(r.runner, "auto-1");
  assert.equal(s.pool.calls.length, 1);
  const { only } = s.pool.calls[0]!;
  assert.equal(only({ id: B } as Task), true);
  assert.equal(only({ id: A } as Task), false);
});

test("startTask: отказы с понятной причиной — пустой scope, зависимость, пересечение, предел, не найдено", () => {
  const s = setup({ maxRunners: 5 });
  s.make("SPR-1-SERVER-EMPTY", []);
  s.make(A, ["src/a.ts"], { draft: true });
  s.make(B, ["src/x.ts"], { depends_on: [A] });
  s.make("SPR-1-SERVER-WORK", ["src/x.ts"]);
  s.board.take(s.pid, "SPR-1-SERVER-WORK", "dev-1");
  const C = "SPR-1-SERVER-CLASH";
  s.make(C, ["src/x.ts/deep.ts"]);

  assert.throws(() => s.auto.startTask(s.pid, "SPR-1-SERVER-EMPTY"), /пустой scope/);
  assert.throws(() => s.auto.startTask(s.pid, B), /ждёт/);
  assert.throws(() => s.auto.startTask(s.pid, C), /пересекается по scope с SPR-1-SERVER-WORK/);
  assert.throws(() => s.auto.startTask(s.pid, "SPR-1-SERVER-WORK"), /нет в new/);
  assert.throws(() => s.auto.startTask(s.pid, "SPR-9-SERVER-NONE"), /не найдена/);
  assert.equal(s.pool.calls.length, 0, "при отказе никого не запускаем");

  const small = setup({ maxRunners: 1 });
  small.make(A, ["src/a.ts"]);
  small.pool.runners.push({ project_id: small.pid, name: "dev-1", task_id: null, alive: true, idle: true, since: "x" });
  assert.throws(() => small.auto.startTask(small.pid, A), /исполнителей уже 1 из 1/);
  assert.equal(small.pool.calls.length, 0);
});

test("POST …/tasks/:id/start: 200 с исполнителем; 409 с причиной, если нельзя", async () => {
  const s = setup({ maxRunners: 5 });
  s.make(A, ["src/a.ts"]);
  s.make("SPR-1-SERVER-EMPTY", []);
  const app = Fastify();
  registerErrorHandler(app);
  registerTasks(app, { db: s.db, board: s.board, autoStart: s.auto });
  const url = (id: string) => `/api/projects/${s.pid}/tasks/${id}/start`;

  const ok = await app.inject({ method: "POST", url: url(A) });
  assert.equal(ok.statusCode, 200, ok.body);
  const body = StartTaskResultSchema.parse(ok.json());
  assert.equal(body.runner, "auto-1");
  assert.equal(body.task.id, A);
  assert.equal(body.task.status, "new");
  assert.equal(s.pool.calls.length, 1);

  const bad = await app.inject({ method: "POST", url: url("SPR-1-SERVER-EMPTY") });
  assert.equal(bad.statusCode, 409, bad.body);
  const err = ApiErrorSchema.parse(bad.json());
  assert.equal(err.error, "conflict");
  assert.match(err.message, /пустой scope/);

  await app.close();
});

// ── Автоплей: kick держит проект в работе ──

const C = "SPR-1-SERVER-GAMMA";
const guards = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };

test("kick: 3 доступные задачи и max_runners=2 — запускает двух; повторный kick и события предел не превышают", () => {
  const s = setup({
    autoStart: true,
    maxRunners: 2,
    prepare: (make) => {
      make(A, ["src/a.ts"]);
      make(B, ["src/b.ts"]);
      make(C, ["src/c.ts"]);
    },
  });
  assert.equal(s.pool.calls.length, 2, "при старте сервиса очередь уже взята: два исполнителя");
  assert.equal(s.auto.kick(s.pid), 0);
  s.make("SPR-1-SERVER-DELTA", ["src/d.ts"]);
  assert.equal(s.pool.calls.length, 2);
  assert.equal(s.pool.list(s.pid).filter((r) => r.alive).length, 2);
  s.auto.dispose();
});

test("включение auto_start (PATCH) на готовой очереди запускает исполнителей; повтор не добавляет", async () => {
  const s = setup({ maxRunners: 2 });
  s.make(A, ["src/a.ts"]);
  s.make(B, ["src/b.ts"]);
  s.make(C, ["src/c.ts"]);
  assert.equal(s.pool.calls.length, 0, "auto_start выключен");
  const app = Fastify();
  registerErrorHandler(app);
  registerProjects(app, { db: s.db, pool: s.pool as never });
  const patch = (body: object) => app.inject({ method: "PATCH", url: `/api/projects/${s.pid}`, payload: body });
  const r = await patch({ auto_start: true });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(s.pool.calls.length, 2);
  const again = await patch({ auto_start: true });
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(s.pool.calls.length, 2, "повторное включение предел не превышает");
  s.pool.runners.length = 0;
  const other = await patch({ description: "новое описание" });
  assert.equal(other.statusCode, 200, other.body);
  assert.equal(s.pool.calls.length, 2, "PATCH без включения никого не запускает");
  await app.close();
  s.auto.dispose();
});

test("merged: задача, ждавшая зависимость, получает исполнителя, если живых нет", async () => {
  const s = setup({ autoStart: true });
  s.make(A, ["src/a.ts"]);
  assert.equal(s.pool.calls.length, 1);
  s.make(B, ["src/b.ts"], { depends_on: [A] });
  s.pool.runners.length = 0; // исполнитель вышел
  s.board.take(s.pid, A, "dev-1");
  await s.board.done(s.pid, A, { force: true, review: false, guards });
  assert.equal(s.pool.calls.length, 1, "A закрыта, но не влита — B ждёт слияния");
  s.board.markMerged(s.pid, A, "abc", "main");
  assert.equal(s.pool.calls.length, 2, "после merged B получила исполнителя");
  s.auto.dispose();
});

test("при старте сервиса проекты с auto_start получают исполнителей; без auto_start — нет", () => {
  const on = setup({ autoStart: true, prepare: (make) => make(A, ["src/a.ts"]) });
  assert.equal(on.pool.calls.length, 1);
  const off = setup({ prepare: (make) => make(A, ["src/a.ts"]) });
  assert.equal(off.pool.calls.length, 0);
  on.auto.dispose();
  off.auto.dispose();
});

test("выход исполнителя освобождает место: следующий берёт очередь; остановка, потолок и ошибка — нет", () => {
  const s = setup({
    autoStart: true,
    maxRunners: 1,
    prepare: (make) => {
      make(A, ["src/a.ts"]);
      make(B, ["src/b.ts"]);
    },
  });
  assert.equal(s.pool.calls.length, 1);
  const name = s.pool.runners[0]!.name;
  s.bus.emit(exitEvent(s.pid, name, "остановлен"));
  s.bus.emit(exitEvent(s.pid, name, "потолок расхода: потрачено $1 из $1"));
  s.bus.emit(exitEvent(s.pid, name, "ОШИБКА ЗАПУСКА: нет движка"));
  s.bus.emit(exitEvent(s.pid, name, "лимит движка: ждите"));
  assert.equal(s.pool.calls.length, 1, "после остановки/потолка/ошибки не перезапускаем");
  s.bus.emit(exitEvent(s.pid, name, "задач больше нет, выхожу"));
  assert.equal(s.pool.calls.length, 2, "исполнитель вышел сам, а задача ещё ждёт");
  s.auto.dispose();
});

test("выключенный auto_start, архивный проект, пустая очередь и достигнутый потолок расхода — никого не запускают", () => {
  const off = setup({ prepare: (make) => make(A, ["src/a.ts"]) });
  assert.equal(off.auto.kick(off.pid), 0);

  const arch = setup({ autoStart: true });
  arch.make(A, ["src/a.ts"]);
  arch.pool.runners.length = 0;
  arch.pool.calls.length = 0;
  updateProject(arch.db, arch.pid, { archived: true });
  assert.equal(arch.auto.kick(arch.pid), 0);
  assert.equal(arch.pool.calls.length, 0);

  const empty = setup({ autoStart: true });
  assert.equal(empty.auto.kick(empty.pid), 0);
  empty.make(A, []);
  assert.equal(empty.auto.kick(empty.pid), 0, "пустой scope — не доступна");
  assert.equal(empty.pool.calls.length, 0);

  const capped = setup({ autoStart: true });
  updateProject(capped.db, capped.pid, { default_budget_usd: 1 });
  const run = insertRun(capped.db, { project_id: capped.pid, task_id: null, agent: "dev-1", role: "worker", engine: "claude", started: nowSecond() });
  finishRun(capped.db, run.id, { finished: nowSecond(), status: "ok", exit_code: 0, seconds: 1 });
  insertUsage(capped.db, { run_id: run.id, status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 2, model: "m" } as Usage);
  capped.make(A, ["src/a.ts"]);
  assert.equal(capped.pool.calls.length, 0, "потолок расхода проекта достигнут");
  for (const x of [off, arch, empty, capped]) x.auto.dispose();
});

// ── Допуск по памяти и процессору ──

test("допуск: мало памяти — автоплей не запускает и повторяет попытку по таймеру; хватает — запускает", async () => {
  let why: string | null = "ждёт памяти: свободно 1.4 ГБ, нужно 2.5 ГБ (запас 2.0 ГБ)";
  let asked = 0;
  const s = setup({
    autoStart: true,
    maxRunners: 3,
    retryMs: 20,
    admit: () => {
      asked++;
      return why;
    },
    prepare: (make) => {
      make(A, ["src/a.ts"]);
      make(B, ["src/b.ts"]);
    },
  });
  assert.equal(s.pool.calls.length, 0, "допуск отказал — никого не запустили");
  assert.ok(asked >= 1);
  assert.equal(s.auto.kick(s.pid), 0, "повторный kick при отказе тоже никого");
  assert.throws(() => s.auto.startTask(s.pid, A), /исполнитель не запущен — ждёт памяти: свободно 1\.4 ГБ/);
  why = null;
  // повтор сам, без событий
  const t0 = Date.now();
  while (s.pool.calls.length < 2 && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.pool.calls.length, 2, "после освобождения памяти повтор запустил двоих");
  s.auto.dispose();
});

test("допуск: пропускает первого и отказывает второму — запущен один", () => {
  let left = 1;
  const s = setup({
    autoStart: true,
    maxRunners: 3,
    admit: () => (left-- > 0 ? null : "ждёт процессора: загрузка 11.0 при пределе 10.8 (12 ядер)"),
    prepare: (make) => {
      make(A, ["src/a.ts"]);
      make(B, ["src/b.ts"]);
    },
  });
  assert.equal(s.pool.calls.length, 1);
  s.auto.dispose();
});

test("допуск: исключение в таймере повтора не роняет процесс — пишется в лог", async () => {
  let calls = 0;
  const s = setup({
    autoStart: true,
    retryMs: 20,
    admit: () => {
      if (++calls === 1) return "ждёт памяти: свободно 0.5 ГБ";
      throw new Error("база недоступна");
    },
    prepare: (make) => make(A, ["src/a.ts"]),
  });
  const logged: string[] = [];
  const orig = console.error;
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  process.on("uncaughtException", onUncaught);
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  try {
    const t0 = Date.now();
    while (calls < 2 && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 10));
  } finally {
    console.error = orig;
    process.off("uncaughtException", onUncaught);
    s.auto.dispose();
  }
  assert.equal(calls, 2, "таймер повтора сработал");
  assert.deepEqual(uncaught, [], "исключение не ушло наружу");
  assert.ok(logged.some((l) => l.includes("база недоступна")), "ошибка записана в лог");
  assert.equal(s.pool.calls.length, 0);
});

// ── Предел сессий движка (engine_concurrency) ──

test("занятые движки: все свободные задачи упираются в занятый claude — автоплей никого не поднимает; освобождение сессии — поднимает", async (t) => {
  const others = Array.from({ length: 6 }, () => holdEngine("claude"));
  t.after(() => others.forEach((r) => r()));
  const s = setup({ autoStart: true, maxRunners: 3, prepare: (make) => make(A, ["src/a.ts"]) });
  assert.equal(s.pool.calls.length, 0, "при старте сервиса: задача ждёт claude 6/6");
  s.make(B, ["src/b.ts"]);
  assert.equal(s.pool.calls.length, 0, "новая задача на том же занятом движке");
  assert.equal(s.auto.kick(s.pid), 0);
  s.bus.emit(exitEvent(s.pid, "auto-9", "отмеченные задачи кончились, выхожу"));
  assert.equal(s.pool.calls.length, 0, "выход исполнителя не перезапускает впустую");
  others[0]!();
  const t0 = Date.now();
  while (s.pool.calls.length === 0 && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 5));
  assert.equal(s.pool.calls.length, 2, "сессия освободилась — две доступные задачи, двое исполнителей");
  s.auto.dispose();
});

test("занятые движки: считаются только запускаемые задачи — задача на занятом codex не добавляет исполнителя", (t) => {
  const codex = Array.from({ length: 3 }, () => holdEngine("codex"));
  t.after(() => codex.forEach((r) => r()));
  const s = setup({
    autoStart: true,
    maxRunners: 5,
    prepare: (make) => {
      make(A, ["src/a.ts"], { engine: "codex" });
      make(B, ["src/b.ts"], { engine: "codex" });
      make(C, ["src/c.ts"]);
    },
  });
  assert.equal(s.pool.calls.length, 1, "запускаемая сейчас только задача на claude");
  s.auto.dispose();
});

test("занятые движки: агент на непоставленном или лимитном движке не делает задачу запускаемой", (t) => {
  const claude = Array.from({ length: 6 }, () => holdEngine("claude"));
  t.after(() => claude.forEach((r) => r()));
  const s = setup({ autoStart: true, maxRunners: 3 });
  updateProject(s.db, s.pid, { agent_pick: "rotate" });
  const backend = getRoleByKey(s.db, "backend")!;
  insertAgent(s.db, { name: "b-codex", role: "worker", engine: "codex", allowed_commands: [], role_id: backend.id });
  // codex не поставлен у сервиса
  Object.assign(s.pool, { installed: (e: string) => e === "claude" });
  s.make(A, ["src/a.ts"]);
  assert.equal(s.pool.calls.length, 0, "запасной codex не поставлен — задача ждёт claude");
  // поставлен, но у него действующий лимит
  Object.assign(s.pool, { installed: () => true });
  const until = nowSecond(new Date(Date.now() + 3_600_000));
  const hit = { engine: "codex", agent: "w1", text: "limit", until_known: true, project_id: s.pid, task_id: null, run_id: null };
  setLimitHit(s.db, { ...hit, time: nowSecond(), until });
  assert.equal(s.auto.kick(s.pid), 0, "запасной codex на лимите — задача ждёт claude");
  setLimitHit(s.db, { ...hit, time: "2026-01-01 00:00:00", until: "2026-01-01 01:00:00" });
  assert.equal(s.auto.kick(s.pid), 1, "лимит прошёл — запасной свободен, исполнитель поднят");
  s.auto.dispose();
});

test("занятые движки: автоплей судит «установлен» по пробе движка реального пула, как исполнитель", async (t) => {
  const claude = Array.from({ length: 6 }, () => holdEngine("claude"));
  t.after(() => claude.forEach((r) => r()));
  for (const ok of [false, true]) {
    const s = setup({ autoStart: true, maxRunners: 3 });
    updateProject(s.db, s.pid, { agent_pick: "rotate" });
    const backend = getRoleByKey(s.db, "backend")!;
    insertAgent(s.db, { name: "b-codex", role: "worker", engine: "codex", allowed_commands: [], role_id: backend.id });
    // адаптер codex у сервиса есть, а probe говорит, поставлен ли он: тот же engineInstalled, что у исполнителя
    let probes = 0;
    const fake = createFakeAdapter({ delayMs: 5 });
    const codex: EngineAdapter = {
      name: "codex",
      run: fake.run,
      probe: () => {
        probes++;
        return Promise.resolve({ installed: ok });
      },
    };
    const real = createPool({ db: s.db, board: s.board, bus: new EventBus(), mergeQueue: createMergeQueue({ db: s.db, board: s.board }), engines: { claude: fake, codex } });
    Object.assign(s.pool, { installed: real.installed, probeEngine: real.probeEngine });
    s.make(A, ["src/a.ts"]);
    assert.equal(s.pool.calls.length, 0, "до пробы codex не считается установленным");
    const t0 = Date.now();
    while (probes === 0 && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(probes, 1, "проба одна на движок, повторный kick берёт ответ из кэша пула");
    assert.equal(real.installed("codex"), ok);
    assert.equal(s.pool.calls.length, ok ? 1 : 0, ok ? "probe: установлен — исполнитель поднят" : "probe: не установлен — задача ждёт claude");
    s.auto.dispose();
  }
});

test("освобождения движка пачкой дают одну проверку очереди; после dispose — ни одной", async (t) => {
  const s = setup({ autoStart: true, maxRunners: 5 });
  const r = Array.from({ length: 3 }, () => holdEngine("claude"));
  t.after(() => r.forEach((x) => x()));
  // живых исполнителей пул «не видит»: каждая проверка очереди поднимает ровно одного — так их и считаем
  s.pool.list = () => [];
  s.make(A, ["src/a.ts"]);
  const kicks = s.pool.calls.length;
  r[0]!();
  r[1]!();
  await new Promise((res) => setImmediate(res));
  await new Promise((res) => setImmediate(res));
  assert.equal(s.pool.calls.length, kicks + 1, "одна проверка на пачку");
  s.auto.dispose();
  r[2]!();
  await new Promise((res) => setImmediate(res));
  await new Promise((res) => setImmediate(res));
  assert.equal(s.pool.calls.length, kicks + 1, "после dispose не запускает");
});

test("dispose снимает повтор: после него автоплей не запускает", async () => {
  let why: string | null = "ждёт памяти: свободно 0.5 ГБ";
  const s = setup({ autoStart: true, retryMs: 20, admit: () => why, prepare: (make) => make(A, ["src/a.ts"]) });
  s.auto.dispose();
  why = null;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(s.pool.calls.length, 0);
});

// ── срок автоплея ──

test("срок автоплея ещё не вышел: исполнитель запускается", () => {
  const s = setup({ autoStart: true, until: "2026-12-10T14:00:00Z", now: () => new Date("2026-12-10T13:59:59Z"), prepare: (make) => make(A, ["src/a.ts"]) });
  assert.equal(s.pool.calls.length, 1, "kickAll при старте службы");
  assert.equal(getProject(s.db, s.pid)!.auto_start, true);
});

test("срок вышел до старта службы: исполнитель не запускается, автоплей выключен, срок очищен", () => {
  const s = setup({ autoStart: true, until: "2026-12-10T14:00:00Z", now: () => new Date("2026-12-10T14:00:00Z"), prepare: (make) => make(A, ["src/a.ts"]) });
  assert.equal(s.pool.calls.length, 0, "на границе срок уже истёк");
  assert.equal(getProject(s.db, s.pid)!.auto_start, false);
  assert.equal(getSetting(s.db, autoplayUntilKey(s.pid)), undefined);
});

test("срок вышел, пока служба работала: новая задача и выход исполнителя не запускают нового", () => {
  let now = new Date("2026-12-10T13:00:00Z");
  const s = setup({ autoStart: true, until: "2026-12-10T14:00:00Z", now: () => now });
  s.make(A, ["src/a.ts"]);
  assert.equal(s.pool.calls.length, 1);
  now = new Date("2026-12-10T14:00:01Z");
  s.make(B, ["src/b.ts"]);
  assert.equal(s.pool.calls.length, 1, "после срока новый автозапуск не проходит");
  assert.equal(getProject(s.db, s.pid)!.auto_start, false);
  // идущий исполнитель не оборван: сервис его не трогает
  assert.equal(s.pool.runners.filter((r) => r.alive).length, 1);
});

test("повтор после отказа в допуске проверяет срок заново", async () => {
  let now = new Date("2026-12-10T13:00:00Z");
  const s = setup({ autoStart: true, until: "2026-12-10T14:00:00Z", now: () => now, admit: () => "мало памяти", retryMs: 10 });
  s.make(A, ["src/a.ts"]);
  assert.equal(s.pool.calls.length, 0);
  now = new Date("2026-12-10T14:00:00Z");
  s.pool.admit = () => null;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(s.pool.calls.length, 0, "срок вышел, пока ждали ресурсы");
  assert.equal(getProject(s.db, s.pid)!.auto_start, false);
});

test("сбой выключения по сроку: исполнитель не запускается, срок остаётся для повтора", (t) => {
  let now = new Date("2026-12-10T13:00:00Z");
  const s = setup({ autoStart: true, until: "2026-12-10T14:00:00Z", now: () => now });
  now = new Date("2026-12-10T15:00:00Z");
  s.db.exec("CREATE TRIGGER fail_off BEFORE UPDATE ON projects BEGIN SELECT RAISE(ABORT, 'диск'); END");
  const errors: string[] = [];
  t.mock.method(console, "error", (m: string) => errors.push(String(m)));
  s.make(A, ["src/a.ts"]);
  assert.equal(s.pool.calls.length, 0);
  assert.match(errors.join("\n"), /диск/);
  assert.equal(getSetting(s.db, autoplayUntilKey(s.pid)), "2026-12-10T14:00:00Z");
  s.db.exec("DROP TRIGGER fail_off");
  assert.equal(s.auto.kick(s.pid), 0);
  assert.equal(getProject(s.db, s.pid)!.auto_start, false, "следующий проход выключил");
});

test("автоплей без срока и ручной startTask срок не проверяют", () => {
  const s = setup({ autoStart: true, now: () => new Date("2099-01-01T00:00:00Z") });
  s.make(A, ["src/a.ts"]);
  assert.equal(s.pool.calls.length, 1);
  assert.equal(getProject(s.db, s.pid)!.auto_start, true);
});
