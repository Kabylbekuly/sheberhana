import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import { insertProject } from "../src/db/projects.ts";
import { listRuns } from "../src/db/runs.ts";
import { getMinFreeMb, setSetting } from "../src/db/settings.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { buildApp } from "../src/api/app.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import {
  AGENT_MB,
  FULL_CHECK_MB,
  admitBlocker,
  admitCheck,
  admitNow,
  machineOverload,
  machineState,
  osProbe,
  overload,
  parsePressure,
  parseSwap,
} from "../src/runner/capacity.ts";
import { acquireCheckSlot, waitingFullChecks } from "../src/runner/check-slots.ts";
import type { AdmitInput, MachineProbe } from "../src/runner/capacity.ts";

const GB = 2 ** 30;
const base: AdmitInput = { availableBytes: 8 * GB, load1: 1, cores: 12, minFreeMb: 2048, pendingAgents: 0, waitingFullChecks: 0 };

/** Подмена execFileSync (первое показание) и execFile (фоновое обновление) одним ответчиком. */
function mockCommands(t: import("node:test").TestContext, answer: (command: string, args: string[]) => string) {
  const sync = t.mock.method(childProcess, "execFileSync", (command: string, args: string[]) => answer(command, args));
  const bg = t.mock.method(childProcess, "execFile", (command: string, args: string[], _o: unknown, cb: (err: Error | null, out: string) => void) => {
    let out = "";
    try {
      out = answer(command, args);
    } catch (err) {
      cb(err as Error, "");
      return {};
    }
    cb(null, out);
    return {};
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return { sync, bg };
}
const flush = () => new Promise((r) => setImmediate(r));

test("osProbe: vm_stat — размер страницы, обновление в фоне раз в 5 с, синхронно — первое и после минуты простоя, fallback", async (t) => {
  let now = Date.now() + 1e9;
  let output = "";
  let fail = false;
  t.mock.method(Date, "now", () => now);
  t.mock.method(os, "platform", () => "darwin");
  t.mock.method(os, "freemem", () => 1024);
  const { sync, bg } = mockCommands(t, (command) => {
    assert.equal(command, "vm_stat");
    if (fail) throw new Error("vm_stat unavailable");
    return output;
  });
  const sample = (page: number) => `Mach Virtual Memory Statistics: (page size of ${page} bytes)
Pages free:                                10.
Pages active:                              99999.
Pages inactive:                            20.
Pages speculative:                         30.
Pages wired down:                          99999.
Pages purgeable:                           40.
`;
  output = sample(16384);
  // первое показание (или после минуты простоя) — сразу
  assert.equal(osProbe.availableBytes(), 100 * 16384);
  assert.equal(sync.mock.callCount(), 1);
  output = sample(4096);
  now += 4999;
  assert.equal(osProbe.availableBytes(), 100 * 16384, "свежее — без запуска");
  assert.equal(sync.mock.callCount() + bg.mock.callCount(), 1);
  now++;
  // устарело: ответ — прежнее, обновление — в фоне, одно на все вопросы, пока не пришло
  assert.equal(osProbe.availableBytes(), 100 * 16384);
  assert.equal(osProbe.availableBytes(), 100 * 16384);
  assert.equal(bg.mock.callCount(), 1);
  assert.equal(sync.mock.callCount(), 1, "синхронно больше не запускается");
  await flush();
  assert.equal(osProbe.availableBytes(), 100 * 4096);
  // фоновое обновление упало — показания нет, ответ — os.freemem()
  fail = true;
  now += 5000;
  osProbe.availableBytes();
  await flush();
  assert.equal(osProbe.availableBytes(), 1024);
  assert.equal(bg.mock.callCount(), 2);
  fail = false;
  // минута без вопросов — снимается сразу; непонятный вывод — os.freemem()
  for (const value of ["", "Pages free: 0.", "unrecognized output"]) {
    output = value;
    now += 60_000;
    assert.equal(osProbe.availableBytes(), 1024);
  }
  assert.equal(sync.mock.callCount(), 4);
  fail = true;
  now += 60_000;
  assert.equal(osProbe.availableBytes(), 1024);
  // не macOS — только os.freemem(), vm_stat не вызывается
  fail = false;
  output = sample(16384);
  t.mock.method(os, "platform", () => "linux");
  t.mock.method(os, "freemem", () => 7 * 2 ** 20);
  syncBuiltinESMExports();
  const calls = sync.mock.callCount() + bg.mock.callCount();
  now += 60_000;
  assert.equal(osProbe.availableBytes(), 7 * 2 ** 20);
  now += 5000;
  assert.equal(osProbe.availableBytes(), 7 * 2 ** 20);
  assert.equal(sync.mock.callCount() + bg.mock.callCount(), calls);
});

test("osProbe: ответ из прежнего показания не ждёт подпроцесса — долгий vm_stat не держит сервис", async (t) => {
  let now = Date.now() + 2e9;
  t.mock.method(Date, "now", () => now);
  t.mock.method(os, "platform", () => "darwin");
  t.mock.method(os, "freemem", () => 1);
  let finish: ((out: string) => void) | undefined;
  t.mock.method(childProcess, "execFileSync", () => "Pages free: 10.\n");
  t.mock.method(childProcess, "execFile", (_c: string, _a: string[], _o: unknown, cb: (err: Error | null, out: string) => void) => {
    finish = (out) => cb(null, out);
    return {};
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal(osProbe.availableBytes(), 10 * 4096);
  now += 5000;
  assert.equal(osProbe.availableBytes(), 10 * 4096, "фоновый vm_stat ещё идёт — ответ сразу");
  now += 30_000;
  assert.equal(osProbe.availableBytes(), 10 * 4096);
  assert.ok(finish, "запущен в фоне");
  finish!("Pages free: 20.\n");
  await flush();
  assert.equal(osProbe.availableBytes(), 20 * 4096);
});

// ---------- допуск по памяти и процессору ----------

test("допуск: памяти и процессора хватает — можно", () => {
  assert.equal(admitBlocker(base), null);
  // ровно запас + новый агент — ещё можно
  assert.equal(admitBlocker({ ...base, availableBytes: (2048 + AGENT_MB) * 2 ** 20 }), null);
});

test("допуск: мало памяти — нельзя, причина «ждёт памяти» со свободным объёмом", () => {
  const why = admitBlocker({ ...base, availableBytes: 1.4 * GB });
  assert.ok(why?.startsWith("ждёт памяти: свободно 1.4 ГБ"), String(why));
  // запас считается вместе с агентами, чей CLI ещё не поднят, и ждущими полными проверками
  const tight = (2048 + AGENT_MB * 3) * 2 ** 20;
  assert.equal(admitBlocker({ ...base, availableBytes: tight, pendingAgents: 2 }), null);
  assert.ok(admitBlocker({ ...base, availableBytes: tight, pendingAgents: 3 })?.startsWith("ждёт памяти"));
  assert.ok(admitBlocker({ ...base, availableBytes: tight - 1, pendingAgents: 2 })?.startsWith("ждёт памяти"));
  const withCheck = (2048 + AGENT_MB + FULL_CHECK_MB) * 2 ** 20;
  assert.equal(admitBlocker({ ...base, availableBytes: withCheck, waitingFullChecks: 1 }), null);
  assert.ok(admitBlocker({ ...base, availableBytes: withCheck, waitingFullChecks: 2 })?.startsWith("ждёт памяти"));
  // отрицательные счётчики не дают лишнего запаса
  assert.equal(admitBlocker({ ...base, availableBytes: (2048 + AGENT_MB) * 2 ** 20, pendingAgents: -3 }), null);
});

test("допуск: обычная загрузка процессора старт не держит — load1 20 на 12 ядрах пускает, нехватка памяти по-прежнему держит", () => {
  assert.equal(admitBlocker({ ...base, load1: 20 }), null);
  assert.equal(admitBlocker({ ...base, cores: 4, load1: 3.6 }), null);
  const why = admitBlocker({ ...base, load1: 20, availableBytes: 1.4 * GB });
  assert.ok(why?.startsWith("ждёт памяти: свободно 1.4 ГБ"), String(why));
});

// ---------- перегрузка машины ----------

test("parsePressure и parseSwap: показания sysctl macOS", () => {
  assert.equal(parsePressure("1"), "normal");
  assert.equal(parsePressure("2"), "warn");
  assert.equal(parsePressure("4"), "critical");
  for (const bad of [undefined, "", "0", "abc", "-1"]) assert.equal(parsePressure(bad), undefined, String(bad));
  assert.deepEqual(parseSwap("total = 5120.00M  used = 3562.94M  free = 1557.06M  (encrypted)"), {
    totalBytes: 5120 * 2 ** 20,
    usedBytes: Math.round(3562.94 * 2 ** 20),
  });
  assert.deepEqual(parseSwap("total = 2.00G  used = 512.00K  free = 2.00G"), { totalBytes: 2 * GB, usedBytes: 512 * 1024 });
  assert.deepEqual(parseSwap("total = 0.00M  used = 0.00M  free = 0.00M"), { totalBytes: 0, usedBytes: 0 });
  for (const bad of [undefined, "", "нет подкачки"]) assert.equal(parseSwap(bad), undefined, String(bad));
});

test("перегрузка: давление памяти высокое или нагрузка не меньше 2 на ядро; 0 на ядро — нагрузка не в счёт", () => {
  assert.equal(overload({ load1: 3, cores: 12 }), null);
  assert.equal(overload({ load1: 23.9, cores: 12, pressure: "normal" }), null);
  assert.deepEqual(overload({ load1: 3, cores: 12, pressure: "warn" }), {
    kind: "memory",
    what: "давление памяти высокое — система выгружает память в подкачку",
  });
  assert.match(overload({ load1: 3, cores: 12, pressure: "critical" })!.what, /^давление памяти критическое/);
  assert.deepEqual(overload({ load1: 43.04, cores: 12 }), { kind: "cpu", what: "нагрузка 43 на 12 ядер, порог 24" });
  assert.deepEqual(overload({ load1: 24, cores: 12 }), { kind: "cpu", what: "нагрузка 24 на 12 ядер, порог 24" });
  assert.equal(overload({ load1: 9, cores: 4, loadPerCore: 2.5 }), null);
  assert.equal(overload({ load1: 10, cores: 4, loadPerCore: 2.5 })?.kind, "cpu");
  assert.equal(overload({ load1: 500, cores: 12, loadPerCore: 0 }), null);
});

test("допуск: перегруженная машина — ждёт разгрузки; нехватка памяти называется первой", () => {
  assert.deepEqual(admitCheck({ ...base, pressure: "warn" }).blocker, {
    kind: "memory",
    text: "ждёт разгрузки машины: давление памяти высокое — система выгружает память в подкачку",
  });
  assert.deepEqual(admitCheck({ ...base, load1: 30 }).blocker, { kind: "cpu", text: "ждёт разгрузки машины: нагрузка 30 на 12 ядер, порог 24" });
  assert.equal(admitBlocker({ ...base, load1: 30, loadPerCore: 0 }), null);
  assert.ok(admitBlocker({ ...base, pressure: "critical", availableBytes: 1.4 * GB })?.startsWith("ждёт памяти: свободно 1.4 ГБ"));
  assert.equal(admitBlocker({ ...base, pressure: "normal" }), null);
});

test("admitNow и machineOverload: порог overload_load_per_core из настроек, мусор — 2; давление из показаний", () => {
  const db = openDb(":memory:");
  let pressure: "normal" | "warn" | undefined;
  let load = 20;
  const probe: MachineProbe = { availableBytes: () => 8 * GB, load1: () => load, cores: () => 12, pressure: () => pressure };
  const counts = { pendingAgents: 0, waitingFullChecks: 0 };
  assert.equal(admitNow(db, probe, counts), null);
  setSetting(db, "overload_load_per_core", "1.5");
  assert.equal(admitNow(db, probe, counts), "ждёт разгрузки машины: нагрузка 20 на 12 ядер, порог 18; данных о потребителях памяти пока нет");
  assert.equal(machineOverload(db, probe)?.kind, "cpu");
  setSetting(db, "overload_load_per_core", "0");
  assert.equal(admitNow(db, probe, counts), null);
  setSetting(db, "overload_load_per_core", "abc");
  load = 24;
  assert.equal(admitNow(db, probe, counts), "ждёт разгрузки машины: нагрузка 24 на 12 ядер, порог 24; данных о потребителях памяти пока нет");
  load = 1;
  pressure = "warn";
  assert.match(admitNow(db, probe, counts) ?? "", /^ждёт разгрузки машины: давление памяти высокое/);
  pressure = "normal";
  assert.equal(machineOverload(db, probe), null);
  assert.deepEqual(machineState(db, { ...probe, swap: () => ({ usedBytes: 3 * GB, totalBytes: 5 * GB }) }), {
    load1: 1,
    cores: 12,
    load_limit: 24,
    pressure: "normal",
    swap_used_bytes: 3 * GB,
    swap_total_bytes: 5 * GB,
    overloaded: null,
  });
  // показаний давления и подкачки нет (не macOS) — их нет и в ответе
  assert.deepEqual(machineState(db, { availableBytes: () => GB, load1: () => 30, cores: () => 12 }), {
    load1: 30,
    cores: 12,
    load_limit: 24,
    pressure: null,
    overloaded: "нагрузка 30 на 12 ядер, порог 24",
  });
});

test("osProbe: давление памяти и подкачка из sysctl на macOS, обновление в фоне раз в 5 с; не macOS — нет показаний", async (t) => {
  let now = Date.now() + 1e9;
  const out: Record<string, string> = { "kern.memorystatus_vm_pressure_level": "2", "vm.swapusage": "total = 1024.00M  used = 512.00M  free = 512.00M" };
  t.mock.method(Date, "now", () => now);
  t.mock.method(os, "platform", () => "darwin");
  const { sync, bg } = mockCommands(t, (command, args) => {
    assert.equal(command, "sysctl");
    return `${out[args[1]!] ?? ""}\n`;
  });
  assert.equal(osProbe.pressure!(), "warn");
  assert.deepEqual(osProbe.swap!(), { usedBytes: 512 * 2 ** 20, totalBytes: GB });
  out["kern.memorystatus_vm_pressure_level"] = "1";
  now += 4999;
  assert.equal(osProbe.pressure!(), "warn", "свежее — без запуска");
  now += 1;
  assert.equal(osProbe.pressure!(), "warn", "устарело — прежнее, обновление в фоне");
  await flush();
  assert.equal(osProbe.pressure!(), "normal");
  const calls = sync.mock.callCount() + bg.mock.callCount();
  t.mock.method(os, "platform", () => "linux");
  syncBuiltinESMExports();
  now += 60_000;
  assert.equal(osProbe.pressure!(), undefined);
  assert.equal(osProbe.swap!(), undefined);
  assert.equal(sync.mock.callCount() + bg.mock.callCount(), calls, "не macOS — sysctl не вызывается");
});

test("admitNow: запас min_free_mb из настроек, по умолчанию на 16 ГБ — 2048; неверное значение — умолчание", () => {
  const db = openDb(":memory:");
  assert.equal(getMinFreeMb(db, 16 * GB), 2048);
  const probe: MachineProbe = { availableBytes: () => 2.6 * GB, load1: () => 0, cores: () => 12, totalBytes: () => 16 * GB };
  const counts = { pendingAgents: 0, waitingFullChecks: 0 };
  assert.equal(admitNow(db, probe, counts), null);
  setSetting(db, "min_free_mb", "4096");
  assert.ok(admitNow(db, probe, counts)?.startsWith("ждёт памяти"));
  setSetting(db, "min_free_mb", "-5");
  assert.equal(getMinFreeMb(db, 16 * GB), 2048);
});

// ---------- допуск в пуле и в GET /api/runners ----------

const TOKEN = "t".repeat(32);
const auth = { authorization: `Bearer ${TOKEN}` };

async function mkRepo(root: string): Promise<string> {
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

test("пул: мало памяти — исполнитель не стартует, причина в GET /api/runners; хватает — стартует, причины нет", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-capacity-api-")));
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: await mkRepo(root), review: false }), "2026-11-29 10:00").id;
  let avail = 1.4 * GB;
  let load = 0;
  let pressure: "normal" | "warn" = "normal";
  const machine: MachineProbe = {
    availableBytes: () => avail,
    load1: () => load,
    cores: () => 12,
    totalBytes: () => 16 * GB,
    pressure: () => pressure,
  };
  const fake = createFakeAdapter({ delayMs: 10 });
  const app = buildApp({ db, token: TOKEN, version: "1.0.0", engines: { fake, claude: fake }, pollMs: 20, machine });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const start = (count = 1) => app.inject({ method: "POST", url: `/api/projects/${pid}/runners`, headers: auth, payload: { count } });
  const runners = () => app.inject({ method: "GET", url: "/api/runners", headers: auth });

  // без отказа — заголовка нет, формат прежний
  const before = await runners();
  assert.equal(before.headers["x-sheberhana-waiting"], undefined);
  assert.ok(Array.isArray(before.json()));

  const refused = await start();
  assert.equal(refused.statusCode, 409);
  assert.match(refused.json().message, /ждёт памяти: свободно 1\.4 ГБ/);
  const waiting = await runners();
  assert.ok(Array.isArray(waiting.json()));
  assert.deepEqual(waiting.json(), []);
  const why = decodeURIComponent(String(waiting.headers["x-sheberhana-waiting"]));
  assert.ok(why.startsWith("ждёт памяти: свободно 1.4 ГБ"), why);

  const agent = insertAgent(db, { name: "capacity-agent", role: "worker", engine: "claude", allowed_commands: [] });
  const startAgent = () => app.inject({ method: "POST", url: `/api/projects/${pid}/runners/agent`, headers: auth, payload: { agent_id: agent.id } });
  const refusedAgent = await startAgent();
  assert.equal(refusedAgent.statusCode, 409);
  assert.match(refusedAgent.json().message, /Агент capacity-agent не запущен: ждёт памяти/);
  assert.deepEqual((await runners()).json(), []);
  assert.equal(listRuns(db, { projectId: pid }).length, 0);

  // процессор загружен тестами — исполнитель всё равно стартует: загрузку держат слоты проверок
  avail = 8 * GB;
  load = 20;
  const ok = await start();
  assert.equal(ok.statusCode, 201);
  assert.equal(ok.json().started.length, 1);
  assert.equal((await runners()).headers["x-sheberhana-waiting"], undefined, "допуск прошёл — причина снята");
  assert.equal((await startAgent()).statusCode, 201);

  // машина перегружена: память есть, но система уже выгружает её в подкачку — следующий ждёт
  pressure = "warn";
  const busy = await start();
  assert.equal(busy.statusCode, 409);
  assert.match(busy.json().message, /Исполнитель не запущен: ждёт разгрузки машины: давление памяти высокое/);
  const why2 = decodeURIComponent(String((await runners()).headers["x-sheberhana-waiting"]));
  assert.ok(why2.startsWith("ждёт разгрузки машины"), why2);
});

test("пул учитывает полную проверку в очереди; причина отказа истекает через две минуты", async (t) => {
  const s = await setup(t);
  const machine: MachineProbe = { availableBytes: () => 3 * GB, load1: () => 0, cores: () => 12, totalBytes: () => 16 * GB };
  const pool = createPool({ db: s.db, board: s.board, bus: new EventBus(), mergeQueue: createMergeQueue({ db: s.db, board: s.board }), engines: { claude: recordingAdapter("claude", s.jobs) }, machine });
  t.after(() => pool.stopAll());
  const first = await acquireCheckSlot("full", () => 1);
  const queued = acquireCheckSlot("full", () => 1);
  t.after(async () => { first.release(); (await queued).release(); });
  assert.equal(waitingFullChecks(), 1);
  // часы заморожены до отказа: момент отказа и «сейчас» — одно и то же время, без гонки под нагрузкой
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  await assert.rejects(pool.start(s.pid, { count: 1 }), /ждёт памяти/);
  assert.deepEqual(pool.list(s.pid), []);
  assert.equal(s.jobs.length, 0);
  clock.mock.mockImplementation(() => now + 119_999);
  assert.match(pool.waiting()!, /ждёт памяти/);
  clock.mock.mockImplementation(() => now + 120_001);
  assert.equal(pool.waiting(), undefined);
  clock.mock.restore();
  first.release();
  (await queued).release();
  assert.equal(waitingFullChecks(), 0);
  assert.equal((await pool.start(s.pid, { count: 1 })).started.length, 1);
});

test("пул: count 3, памяти хватает на одного — один стартует, в ответе предупреждение", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-capacity-pool-")));
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: await mkRepo(root), review: false }), "2026-11-29 10:00").id;
  const board = createBoard({ db, bus: new EventBus() });
  board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "x", scope: ["src/a/"] }));
  // ровно на одного: запас (2048 на 16 ГБ) + агент; второй уже учитывает первого, чей агент ещё не поднят
  const machine: MachineProbe = { availableBytes: () => (2048 + AGENT_MB) * 2 ** 20, load1: () => 0, cores: () => 12, totalBytes: () => 16 * GB };
  const fake = createFakeAdapter({ delayMs: 200 });
  const pool = createPool({ db, board, bus: new EventBus(), mergeQueue: createMergeQueue({ db, board }), engines: { fake, claude: fake }, pollMs: 20, machine });
  t.after(async () => {
    await pool.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const r = await pool.start(pid, { count: 3 });
  assert.equal(r.started.length, 1);
  assert.ok(r.warning?.startsWith("Запущено 1 из 3: ждёт памяти"), r.warning);
  assert.ok(pool.waiting()?.startsWith("ждёт памяти"));
});

test("пул: простаивающий исполнитель не считается ждущим агента — второй стартует на запасе для одного", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-capacity-idle-")));
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: await mkRepo(root), review: false }), "2026-11-29 10:00").id;
  const board = createBoard({ db, bus: new EventBus() });
  // задачу A ведёт чужой исполнитель, B ждёт её — нашему брать нечего, он простаивает в ожидании
  board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-A-BUSY", title: "a", scope: ["src/a/"] }));
  board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-A-NEXT", title: "b", scope: ["src/b/"], depends_on: ["SPR-1-A-BUSY"] }));
  board.take(pid, "SPR-1-A-BUSY", "dev-9");
  // ровно на одного нового агента: живой не простаивающий исполнитель без сессии съел бы этот запас
  const machine: MachineProbe = { availableBytes: () => (2048 + AGENT_MB) * 2 ** 20, load1: () => 0, cores: () => 12, totalBytes: () => 16 * GB };
  const fake = createFakeAdapter({ delayMs: 5 });
  const pool = createPool({ db, board, bus: new EventBus(), mergeQueue: createMergeQueue({ db, board }), engines: { fake, claude: fake }, pollMs: 20, machine });
  t.after(async () => {
    await pool.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.equal((await pool.start(pid, { count: 1 })).started.length, 1);
  // брать нечего — исполнитель простаивает, агента у него нет (прежний счёт брал его как ждущего агента — отказ)
  await until(() => pool.list(pid).length === 1 && pool.list(pid).every((r) => r.alive && r.idle));
  assert.equal(pool.admit(), null);
  assert.equal((await pool.start(pid, { count: 1 })).started.length, 1);
});

test("рабочий сервис включает допуск по показаниям этой машины (osProbe)", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-capacity-main-")));
  const repo = await mkRepo(home);
  t.mock.method(osProbe, "availableBytes", () => 0);
  t.mock.method(osProbe, "load1", () => 0);
  const { start } = await import("../src/main.ts");
  const { app } = await start({ port: 0, home });
  t.after(async () => {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const headers = { authorization: `Bearer ${fs.readFileSync(path.join(home, "token"), "utf8").trim()}` };
  const created = await app.inject({ method: "POST", url: "/api/projects", headers, payload: { name: "demo", path: repo } });
  assert.equal(created.statusCode, 201, created.body);
  const pid = created.json().id;
  const refused = await app.inject({ method: "POST", url: `/api/projects/${pid}/runners`, headers, payload: { count: 1 } });
  assert.equal(refused.statusCode, 409, refused.body);
  assert.match(refused.json().message, /ждёт памяти: свободно 0\.0 ГБ/);
});

test("пул без показаний машины — допуск не проверяется", async () => {
  const db = openDb(":memory:");
  const board = createBoard({ db, bus: new EventBus() });
  const pool = createPool({ db, board, bus: new EventBus(), mergeQueue: createMergeQueue({ db, board }), engines: {} });
  assert.equal(pool.admit(), null);
  assert.equal(pool.waiting(), undefined);
});

// ---------- вспомогательное ----------

function recordingAdapter(name: string, jobs: { engine: string; job: EngineJob }[]): EngineAdapter {
  const fake = createFakeAdapter({ delayMs: 5 });
  return {
    name,
    probe: fake.probe!,
    run(job) {
      jobs.push({ engine: name, job });
      return fake.run(job);
    },
  };
}

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-capacity-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo }), "2026-11-29 10:00");
  const board = createBoard({ db, bus: new EventBus() });
  const pid = p.id;
  const jobs: { engine: string; job: EngineJob }[] = [];
  return { db, board, pid, jobs };
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

