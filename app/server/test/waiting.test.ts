import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema, PhonePairSchema, ProjectWaitingSchema } from "@sheberhana/shared";
import { SESSION_COOKIE, readCookie } from "../src/token.ts";
import type { ProjectWaiting, Runner } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { setSetting } from "../src/db/settings.ts";
import { updateTask } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { buildApp } from "../src/api/app.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { AGENT_MB, admitCheck, engineLoad, holdEngine } from "../src/runner/capacity.ts";
import type { AdmitInput, MachineProbe } from "../src/runner/capacity.ts";
import { acquireCheckSlot } from "../src/runner/check-slots.ts";
import { hideMachine, projectWaiting } from "../src/overview/waiting.ts";
import type { WaitingPool } from "../src/overview/waiting.ts";

// GET /api/projects/:pid/waiting: почему новые задачи не стартуют (dep, scope, no_runner, engine, memory)
// с id мешающей задачи и загрузка — исполнители, движки, проверки, память.

const GB = 2 ** 30;
const MB = 2 ** 20;
const TOKEN = "t".repeat(32);
const auth = { authorization: `Bearer ${TOKEN}` };
const PHONE_HOST = "mac.tail1234.ts.net";

/** Вход с телефона по коду пары: кука сессии и заголовки tailnet. */
async function phoneHeaders(app: ReturnType<typeof buildApp>): Promise<Record<string, string>> {
  const pair = PhonePairSchema.parse((await app.inject({ method: "POST", url: "/api/pair", headers: auth })).json());
  const opened = await app.inject({ url: `/pair/${pair.code}`, headers: { host: PHONE_HOST, "user-agent": "iPhone Safari" } });
  const raw = opened.headers["set-cookie"];
  const secret = readCookie((Array.isArray(raw) ? raw[0] : raw)?.split(";")[0], SESSION_COOKIE);
  assert.ok(secret, "нет куки сессии");
  return { host: PHONE_HOST, origin: `https://${PHONE_HOST}`, cookie: `${SESSION_COOKIE}=${secret}` };
}

function setup(t: { after: (fn: () => void | Promise<void>) => void }, machine?: MachineProbe) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-waiting-")));
  const db = openDb(":memory:");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const project = (name: string) => insertProject(db, CreateProjectSchema.parse({ name, path: root, review: false }), "2026-11-30 10:00").id;
  const fake = createFakeAdapter({ delayMs: 10 });
  const app = buildApp({
    db,
    bus,
    token: TOKEN,
    version: "1.0.0",
    engines: { fake, claude: fake },
    pollMs: 20,
    phone: { tailscaleName: async () => PHONE_HOST },
    ...(machine ? { machine } : {}),
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const mk = (pid: number, id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`], ...extra }));
  const get = async (pid: number | string): Promise<ProjectWaiting> => {
    const r = await app.inject({ url: `/api/projects/${pid}/waiting`, headers: auth });
    assert.equal(r.statusCode, 200, r.body);
    return ProjectWaitingSchema.parse(r.json());
  };
  return { db, app, project, mk, get };
}

const byId = (w: ProjectWaiting) => new Map(w.tasks.map((x) => [x.task_id, x]));

test("API: dep и scope с id мешающей задачи, пустой scope без id, движок занят, нет исполнителя без автозапуска", async (t) => {
  const s = setup(t);
  const pid = s.project("demo");
  // dep: ждёт незакрытую зависимость; невлитая закрытая — она же в blocker_id
  s.mk(pid, "SPR-1-SERVER-BASE");
  s.mk(pid, "SPR-1-SERVER-NEEDS_BASE", { depends_on: ["SPR-1-SERVER-BASE"] });
  s.mk(pid, "SPR-1-SERVER-DONE_DEP");
  updateTask(s.db, pid, "SPR-1-SERVER-DONE_DEP", { status: "done" });
  s.mk(pid, "SPR-1-SERVER-NEEDS_MERGE", { depends_on: ["SPR-1-SERVER-DONE_DEP"] });
  // scope: пересечение с задачей в работе
  s.mk(pid, "SPR-1-SERVER-HOLDER", { scope: ["src/shared/"] });
  updateTask(s.db, pid, "SPR-1-SERVER-HOLDER", { status: "work" });
  s.mk(pid, "SPR-1-SERVER-CLASH", { scope: ["src/shared/a.ts"] });
  // пустой scope
  s.mk(pid, "SPR-1-SERVER-EMPTY", { scope: [] });
  // порядок: приоритет важнее ID — P0 с последним ID первой, P3 с первым ID последней
  s.mk(pid, "SPR-1-SERVER-ZZ_URGENT", { priority: "P0" });
  s.mk(pid, "SPR-1-SERVER-AA_LATER", { priority: "P3" });

  const w = await s.get(pid);
  const m = byId(w);
  assert.deepEqual(
    { kind: m.get("SPR-1-SERVER-NEEDS_BASE")?.kind, blocker: m.get("SPR-1-SERVER-NEEDS_BASE")?.blocker_id },
    { kind: "dep", blocker: "SPR-1-SERVER-BASE" },
  );
  assert.match(m.get("SPR-1-SERVER-NEEDS_BASE")!.text, /ждёт: SPR-1-SERVER-BASE/);
  assert.deepEqual(
    { kind: m.get("SPR-1-SERVER-NEEDS_MERGE")?.kind, blocker: m.get("SPR-1-SERVER-NEEDS_MERGE")?.blocker_id },
    { kind: "dep", blocker: "SPR-1-SERVER-DONE_DEP" },
  );
  assert.match(m.get("SPR-1-SERVER-NEEDS_MERGE")!.text, /ждёт слияния SPR-1-SERVER-DONE_DEP/);
  assert.deepEqual(
    { kind: m.get("SPR-1-SERVER-CLASH")?.kind, blocker: m.get("SPR-1-SERVER-CLASH")?.blocker_id },
    { kind: "scope", blocker: "SPR-1-SERVER-HOLDER" },
  );
  assert.equal(m.get("SPR-1-SERVER-EMPTY")?.kind, "scope");
  assert.equal(m.get("SPR-1-SERVER-EMPTY")?.blocker_id, undefined);
  assert.match(m.get("SPR-1-SERVER-EMPTY")!.text, /пустой scope/);
  // свободная задача без исполнителей и без автозапуска — no_runner, без id
  const base = m.get("SPR-1-SERVER-BASE");
  assert.equal(base?.kind, "no_runner");
  assert.equal(base?.blocker_id, undefined);
  assert.match(base!.text, /автозапуск выключен/);
  // не new — не в списке; порядок — по приоритету и ID
  assert.equal(m.has("SPR-1-SERVER-HOLDER"), false);
  assert.equal(m.has("SPR-1-SERVER-DONE_DEP"), false);
  assert.deepEqual(
    w.tasks.map((x) => x.task_id),
    [
      "SPR-1-SERVER-ZZ_URGENT",
      "SPR-1-SERVER-BASE",
      "SPR-1-SERVER-CLASH",
      "SPR-1-SERVER-EMPTY",
      "SPR-1-SERVER-NEEDS_BASE",
      "SPR-1-SERVER-NEEDS_MERGE",
      "SPR-1-SERVER-AA_LATER",
    ],
  );

  // engine: все сессии claude заняты — задача ждёт движок, раньше чем исполнителя
  setSetting(s.db, "engine_concurrency", JSON.stringify({ claude: 1 }));
  const release = holdEngine("claude");
  t.after(release);
  const busy = byId(await s.get(pid)).get("SPR-1-SERVER-BASE");
  assert.deepEqual({ kind: busy?.kind, engine: busy?.engine }, { kind: "engine", engine: "claude" });
  assert.match(busy!.text, /ждёт движок claude: 1\/1/);
  // причины правил важнее движка
  assert.equal(byId(await s.get(pid)).get("SPR-1-SERVER-NEEDS_BASE")?.kind, "dep");
  release();
  assert.equal(byId(await s.get(pid)).get("SPR-1-SERVER-BASE")?.kind, "no_runner");
});

test("API: мало памяти при автозапуске — memory, загрузка: исполнители, движки, проверки, память и причина недопуска", async (t) => {
  let avail = 1.4 * GB;
  let load = 0;
  const machine: MachineProbe = { availableBytes: () => avail, load1: () => load, cores: () => 12, totalBytes: () => 16 * GB };
  const s = setup(t, machine);
  const pid = s.project("demo");
  updateProject(s.db, pid, { auto_start: true, max_runners: 3 });
  setSetting(s.db, "min_free_mb", "1024");
  setSetting(s.db, "check_slots", "1");
  setSetting(s.db, "engine_concurrency", JSON.stringify({ claude: 4 }));
  s.mk(pid, "SPR-1-SERVER-FREE");
  const release = holdEngine("claude");
  t.after(release);
  const slot = await acquireCheckSlot("full", () => 1);
  t.after(() => slot.release());
  const queued = acquireCheckSlot("full", () => 1);
  t.after(() => void queued.then((x) => x.release()));

  const w = await s.get(pid);
  const free = byId(w).get("SPR-1-SERVER-FREE");
  assert.equal(free?.kind, "memory");
  assert.equal(free?.blocker_id, undefined);
  assert.match(free!.text, /исполнитель не запущен — ждёт памяти: свободно 1\.4 ГБ/);

  assert.deepEqual(w.load.runners, { live: 0, idle: 0, max: 3 });
  assert.equal(w.load.auto_start, true);
  assert.deepEqual(w.load.engines.find((e) => e.engine === "claude"), { engine: "claude", busy: 1, limit: 4 });
  // fake — подключён, предела нет
  assert.deepEqual(w.load.engines.find((e) => e.engine === "fake"), { engine: "fake", busy: 0 });
  assert.deepEqual(w.load.checks.full, { running: 1, waiting: 1, limit: 1 });
  // память: ждущая полная проверка (1.5 ГБ) + агент (0.5 ГБ) + запас 1 ГБ
  assert.deepEqual(w.load.memory, {
    available_bytes: Math.round(1.4 * GB),
    need_bytes: (1024 + AGENT_MB + 1536) * MB,
    min_free_bytes: 1024 * MB,
    load1: 0,
    cores: 12,
  });
  assert.equal(w.load.admit?.kind, "memory");
  assert.match(w.load.admit!.text, /^ждёт памяти/);

  // процессор загружен (20 на 12 ядрах), памяти хватает — допуск проходит: задача не стоит, причины недопуска нет,
  // «ждёт процессора» нигде не пишется; загрузка видна в показаниях
  avail = 16 * GB;
  load = 20;
  const ok = await s.get(pid);
  assert.equal(byId(ok).has("SPR-1-SERVER-FREE"), false);
  assert.equal(ok.load.admit, undefined);
  assert.equal(ok.load.memory?.load1, 20);
  assert.doesNotMatch(JSON.stringify(ok), /процессора/);
  // GET ожидания не записывает причину отказа пула: X-Sheberhana-Waiting — прежний отказ автоплея (при создании
  // задачи, 1.4 ГБ), а не показанный сейчас (1.0 ГБ)
  const header = async () => decodeURIComponent(String((await s.app.inject({ url: "/api/runners", headers: auth })).headers["x-sheberhana-waiting"]));
  const before = await header();
  assert.match(before, /свободно 1\.4 ГБ/);
  avail = 1 * GB;
  assert.match((await s.get(pid)).load.admit!.text, /свободно 1\.0 ГБ/);
  assert.equal(await header(), before);
});

test("API с телефона: причины по задачам есть, данных машины нет — ни движков, ни памяти, ни чисел в текстах", async (t) => {
  let avail = 1.4 * GB;
  const machine: MachineProbe = { availableBytes: () => avail, load1: () => 0, cores: () => 12, totalBytes: () => 16 * GB };
  const s = setup(t, machine);
  const pid = s.project("demo");
  updateProject(s.db, pid, { auto_start: true, max_runners: 3 });
  setSetting(s.db, "min_free_mb", "1024");
  s.mk(pid, "SPR-1-SERVER-BASE");
  s.mk(pid, "SPR-1-SERVER-NEEDS_BASE", { depends_on: ["SPR-1-SERVER-BASE"] });
  const phone = await phoneHeaders(s.app);
  const read = async () => {
    const r = await s.app.inject({ url: `/api/projects/${pid}/waiting`, headers: phone });
    assert.equal(r.statusCode, 200, r.body);
    return ProjectWaitingSchema.parse(r.json());
  };

  // память: kind остаётся, показаний машины нет; владелец по токену видит всё
  const w = await read();
  assert.equal(w.load.machine_hidden, true);
  assert.deepEqual(w.load.engines, []);
  assert.equal(w.load.memory, undefined);
  assert.deepEqual(w.load.admit, { kind: "memory", text: "ждёт памяти машины" });
  const base = byId(w).get("SPR-1-SERVER-BASE")!;
  assert.deepEqual(base, { task_id: "SPR-1-SERVER-BASE", kind: "memory", text: "SPR-1-SERVER-BASE: исполнитель не запущен — ждёт памяти машины" });
  // dep — как у владельца, с id мешающей задачи
  assert.deepEqual(
    { kind: byId(w).get("SPR-1-SERVER-NEEDS_BASE")?.kind, blocker: byId(w).get("SPR-1-SERVER-NEEDS_BASE")?.blocker_id },
    { kind: "dep", blocker: "SPR-1-SERVER-BASE" },
  );
  assert.deepEqual(w.load.runners, { live: 0, idle: 0, max: 3 });
  const owner = await s.get(pid);
  assert.equal(owner.load.machine_hidden, undefined);
  assert.ok(owner.load.memory);
  assert.ok(owner.load.engines.length > 0);

  // движок: без имени движка и предела
  avail = 16 * GB;
  setSetting(s.db, "engine_concurrency", JSON.stringify({ claude: 1 }));
  const release = holdEngine("claude");
  t.after(release);
  const eng = byId(await read()).get("SPR-1-SERVER-BASE")!;
  assert.deepEqual(eng, { task_id: "SPR-1-SERVER-BASE", kind: "engine", text: "SPR-1-SERVER-BASE: ждёт свободный движок" });
  assert.equal(byId(await s.get(pid)).get("SPR-1-SERVER-BASE")?.engine, "claude");
});

// cpu допуск больше не выдаёт, но схема его держит (старые ответы) — hideMachine прячет и его
test("hideMachine: процессор без загрузки и ядер, dep/scope/no_runner без изменений", () => {
  const w: ProjectWaiting = {
    tasks: [
      { task_id: "A", kind: "cpu", text: "A: исполнитель не запущен — ждёт процессора: загрузка 11.0 при пределе 9.6 (12 ядер)" },
      { task_id: "B", kind: "no_runner", text: "B: автозапуск выключен" },
      { task_id: "C", kind: "scope", text: "C: пересекается", blocker_id: "D" },
    ],
    load: {
      runners: { live: 1, idle: 0, max: 2 },
      auto_start: true,
      engines: [{ engine: "claude", busy: 1, limit: 6 }],
      checks: { fast: { running: 0, waiting: 0, limit: 2 }, full: { running: 0, waiting: 0, limit: 1 }, running: 0, waiting: 0 },
      memory: { available_bytes: GB, need_bytes: GB, min_free_bytes: GB, load1: 11, cores: 12 },
      admit: { kind: "cpu", text: "ждёт процессора: загрузка 11.0 при пределе 9.6 (12 ядер)" },
    },
  };
  const h = hideMachine(w);
  assert.deepEqual(h.tasks, [
    { task_id: "A", kind: "cpu", text: "A: исполнитель не запущен — ждёт процессора машины" },
    w.tasks[1],
    w.tasks[2],
  ]);
  assert.deepEqual(h.load, {
    runners: w.load.runners,
    auto_start: true,
    engines: [],
    checks: w.load.checks,
    admit: { kind: "cpu", text: "ждёт процессора машины" },
    machine_hidden: true,
  });
});

test("API: без показаний машины памяти нет; проект не найден — 404, неверный ID — 404", async (t) => {
  const s = setup(t);
  const pid = s.project("demo");
  const w = await s.get(pid);
  assert.equal(w.load.memory, undefined);
  assert.equal(w.load.admit, undefined);
  assert.deepEqual(w.tasks, []);
  const missing = await s.app.inject({ url: "/api/projects/999/waiting", headers: auth });
  assert.equal(missing.statusCode, 404);
  assert.match(missing.json().message, /Проект 999 не найден/);
  const bad = await s.app.inject({ url: "/api/projects/abc/waiting", headers: auth });
  assert.equal(bad.statusCode, 404);
  assert.match(bad.json().message, /Проект abc не найден/);
});

function fakePool(runners: Partial<Runner>[], admit?: AdmitInput): WaitingPool {
  return {
    list: (pid: number) =>
      runners.map((r, i) => ({ project_id: pid, name: `r-${i}`, task_id: null, alive: true, idle: false, ...r })),
    ...(admit ? { admitState: () => admit } : {}),
  };
}

test("расчёт: исполнителей max_runners — no_runner с текстом startBlocker; свободный исполнитель — задача не стоит", (t) => {
  const db = openDb(":memory:");
  const board = createBoard({ db, bus: new EventBus() });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-waiting-calc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: root }), "2026-11-30 10:00").id;
  updateProject(db, pid, { auto_start: true, max_runners: 2 });
  board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-SERVER-FREE", title: "x", scope: ["src/a/"] }));
  const low: AdmitInput = { availableBytes: 1 * GB, load1: 0, cores: 12, minFreeMb: 2048, pendingAgents: 0, waitingFullChecks: 0 };

  const full = projectWaiting(db, fakePool([{ task_id: "SPR-1-SERVER-X" }, { task_id: "SPR-1-SERVER-Y" }], low), pid)!;
  const t1 = full.tasks[0]!;
  assert.equal(t1.kind, "no_runner");
  assert.match(t1.text, /исполнителей уже 2 из 2 \(max_runners\)/);
  assert.deepEqual(full.load.runners, { live: 2, idle: 0, max: 2 });

  // мёртвый исполнитель не считается
  const dead = projectWaiting(db, fakePool([{ task_id: "SPR-1-SERVER-X" }, { alive: false }], low), pid)!;
  assert.equal(dead.tasks[0]?.kind, "memory");
  assert.equal(dead.load.runners.live, 1);

  // свободный живой исполнитель возьмёт задачу сам: ни предел, ни память не мешают
  const idle = projectWaiting(db, fakePool([{ task_id: "SPR-1-SERVER-X" }, { task_id: null }], low), pid)!;
  assert.deepEqual(idle.tasks, []);
  assert.deepEqual(idle.load.runners, { live: 2, idle: 1, max: 2 });

  // отключённый проект — no_runner
  updateProject(db, pid, { archived: true });
  const off = projectWaiting(db, fakePool([]), pid)!;
  assert.equal(off.tasks[0]?.kind, "no_runner");
  assert.match(off.tasks[0]!.text, /проект отключён/);
  assert.equal(off.load.auto_start, false);
  assert.equal(projectWaiting(db, fakePool([]), 999), undefined);
});

test("admitCheck: нужная память и вид причины; engineLoad: перечисленные и занятые движки по имени", (t) => {
  const base: AdmitInput = { availableBytes: 8 * GB, load1: 1, cores: 12, minFreeMb: 2048, pendingAgents: 1, waitingFullChecks: 0 };
  assert.deepEqual(admitCheck(base), { needBytes: (2048 + 2 * AGENT_MB) * MB, blocker: null });
  assert.equal(admitCheck({ ...base, availableBytes: 2 * GB }).blocker?.kind, "memory");
  // загрузка процессора вид cpu не даёт: старт держит только память
  assert.deepEqual(admitCheck({ ...base, load1: 20 }), { needBytes: (2048 + 2 * AGENT_MB) * MB, blocker: null });
  assert.equal(admitCheck({ ...base, availableBytes: 2 * GB, load1: 20 }).blocker?.kind, "memory");

  const db = openDb(":memory:");
  const r = holdEngine("zeta");
  t.after(r);
  assert.deepEqual(engineLoad(db, ["codex", "claude"]), [
    { engine: "claude", busy: 0, limit: 6 },
    { engine: "codex", busy: 0, limit: 3 },
    { engine: "zeta", busy: 1 },
  ]);
  r();
  assert.deepEqual(engineLoad(db, []), []);
});
