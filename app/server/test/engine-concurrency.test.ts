import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { insertRun, listRuns } from "../src/db/runs.ts";
import { DEFAULT_ENGINE_CONCURRENCY, getEngineConcurrency, setSetting } from "../src/db/settings.ts";
import { getTask, listEvents, updateTask } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { buildApp } from "../src/api/app.ts";
import { engineBusy, engineHold, engineSessions, holdEngine, onEngineFree, waitEngineFree } from "../src/runner/capacity.ts";
import { ONLY_DONE_REASON, runWorker } from "../src/runner/worker.ts";
import { startableEngine } from "../src/runner/worker-claim.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

// Предел одновременных сессий движка (engine_concurrency): выбор задачи не отдаёт задачу занятого движка,
// исполнитель ждёт сессию, а не выходит и не захватывает задачу повторно.

/** Занять n сессий движка «из других проектов»; вернуть освобождения по одной. */
function hold(engine: string, n: number): (() => void)[] {
  return Array.from({ length: n }, () => holdEngine(engine));
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("не дождался");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Адаптер, который считает одновременные запуски. */
function counting(stats: { now: number; max: number; tasks: string[] }): EngineAdapter {
  const fake = createFakeAdapter({ delayMs: 20 });
  return {
    name: "fake",
    probe: fake.probe!,
    async *run(job) {
      stats.now++;
      stats.max = Math.max(stats.max, stats.now);
      stats.tasks.push(job.taskId ?? "");
      try {
        yield* fake.run(job);
      } finally {
        stats.now--;
      }
    },
  };
}

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-engine-conc-")));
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
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "! grep -q bad shared.txt" }), "2026-11-30 10:00").id;
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`], ...extra }));
  const stats = { now: 0, max: 0, tasks: [] as string[] };
  const waits: (string | null)[] = [];
  const idle: boolean[] = [];
  const lines: string[] = [];
  const ac = new AbortController();
  t.after(() => ac.abort());
  const opts = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
    db,
    board,
    bus,
    projectId: pid,
    name: "w1",
    engine: "claude",
    engines: { claude: counting(stats), codex: counting(stats) },
    review: false,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal: ac.signal,
    peers: () => [],
    setIdle: (v) => idle.push(v),
    setWaiting: (why) => waits.push(why),
    log: (l) => lines.push(l),
    ...extra,
  });
  return { db, pid, board, mk, stats, waits, idle, lines, opts, root, repo };
}

test("engine_concurrency: умолчания claude 6, codex 3, antigravity 2, qwen 3; настройка перекрывает по ключам; неверное — умолчание", () => {
  const db = openDb(":memory:");
  assert.deepEqual({ ...DEFAULT_ENGINE_CONCURRENCY }, { claude: 6, codex: 3, antigravity: 2, qwen: 3 });
  assert.equal(getEngineConcurrency(db, "claude"), 6);
  assert.equal(getEngineConcurrency(db, "codex"), 3);
  assert.equal(getEngineConcurrency(db, "antigravity"), 2);
  assert.equal(getEngineConcurrency(db, "qwen"), 3);
  assert.equal(getEngineConcurrency(db, "fake"), undefined, "движка нет в умолчаниях — без предела");
  setSetting(db, "engine_concurrency", JSON.stringify({ claude: 2, fake: 1, codex: 0, antigravity: "x" }));
  assert.equal(getEngineConcurrency(db, "claude"), 2);
  assert.equal(getEngineConcurrency(db, "fake"), 1);
  assert.equal(getEngineConcurrency(db, "codex"), 3, "0 — неверно, умолчание");
  assert.equal(getEngineConcurrency(db, "antigravity"), 2);
  assert.equal(getEngineConcurrency(db, "toString"), undefined);
  setSetting(db, "engine_concurrency", "{не json");
  assert.equal(getEngineConcurrency(db, "claude"), 6);
});

test("сессии движка: занятие, повторное освобождение ничего не делает, событие освобождения, причина «ждёт движок claude: 6/6»", async () => {
  const db = openDb(":memory:");
  const freed: string[] = [];
  const off = onEngineFree((e) => freed.push(e));
  const held = hold("claude", 6);
  assert.equal(engineSessions("claude"), 6);
  assert.equal(engineBusy(db, "claude"), "ждёт движок claude: 6/6");
  assert.equal(engineBusy(db, "fake"), null, "без предела — не занят");
  held[0]!();
  held[0]!();
  assert.equal(engineSessions("claude"), 5);
  assert.deepEqual(freed, ["claude"]);
  assert.equal(engineBusy(db, "claude"), null);
  for (const r of held) r();
  assert.equal(engineSessions(), 0);
  off();
  // ожидание прерывается освобождением, не дожидаясь опроса
  const r = holdEngine("codex");
  const ac = new AbortController();
  const t0 = Date.now();
  const w = waitEngineFree(ac.signal, 10_000);
  r();
  await w;
  assert.ok(Date.now() - t0 < 1000);
  // и отменой
  const ac2 = new AbortController();
  const w2 = waitEngineFree(ac2.signal, 10_000);
  ac2.abort();
  await w2;
});

test("седьмая задача claude не стартует, пока заняты 6 сессий; исполнитель ждёт, не выходит и не захватывает её; после освобождения стартует без перезапуска", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-SERVER-SEVENTH");
  const others = hold("claude", 6);
  t.after(() => others.forEach((r) => r()));
  const before = listEvents(s.db, s.pid, "SPR-1-SERVER-SEVENTH").length;
  let finished = false;
  const p = runWorker(s.opts()).then((r) => {
    finished = true;
    return r;
  });
  await until(() => s.waits.includes("ждёт движок claude: 6/6"));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(finished, false, "исполнитель не вышел");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-SEVENTH")!.status, "new");
  assert.equal(listEvents(s.db, s.pid, "SPR-1-SERVER-SEVENTH").length, before, "задача не захватывалась и не возвращалась — журнал без записей");
  assert.equal(s.stats.tasks.length, 0);
  assert.equal(s.idle.at(-1), true, "ждущий — простаивающий");
  assert.equal(engineSessions("claude"), 6);

  others[0]!();
  const r = await p;
  assert.equal(r.reason, "задач больше нет, выхожу");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-SEVENTH")!.status, "done");
  assert.deepEqual(s.stats.tasks, ["SPR-1-SERVER-SEVENTH"]);
  assert.equal(s.waits.at(-1), null, "причина ожидания снята");
  assert.equal(engineSessions("claude"), 5, "сессия исполнителя отпущена после задачи");
});

test("два исполнителя при пределе 1: сессий не больше одной, обе задачи сделаны, никто не вышел раньше времени", async (t) => {
  const s = await setup(t);
  setSetting(s.db, "engine_concurrency", JSON.stringify({ claude: 1 }));
  s.mk("SPR-1-SERVER-ONE");
  s.mk("SPR-1-SERVER-TWO");
  const peers = [
    { name: "w1", alive: true, idle: false },
    { name: "w2", alive: true, idle: false },
  ];
  const [a, b] = await Promise.all([
    runWorker(s.opts({ name: "w1", peers: () => peers })).finally(() => (peers[0]!.alive = false)),
    runWorker(s.opts({ name: "w2", peers: () => peers })).finally(() => (peers[1]!.alive = false)),
  ]);
  assert.equal(s.stats.max, 1);
  assert.deepEqual([...s.stats.tasks].sort(), ["SPR-1-SERVER-ONE", "SPR-1-SERVER-TWO"]);
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-ONE")!.status, "done");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-TWO")!.status, "done");
  assert.equal(a.reason, "задач больше нет, выхожу");
  assert.equal(b.reason, "задач больше нет, выхожу");
  assert.equal(engineSessions(), 0);
});

test("задача с запасным движком уходит на него, если основной занят: агент роли на codex", async (t) => {
  const s = await setup(t);
  updateProject(s.db, s.pid, { agent_pick: "rotate" });
  const backend = getRoleByKey(s.db, "backend")!;
  insertAgent(s.db, { name: "backend-claude", role: "worker", engine: "claude", model: "sonnet", allowed_commands: [], role_id: backend.id });
  const spare = insertAgent(s.db, { name: "backend-codex", role: "worker", engine: "codex", model: "gpt", allowed_commands: [], role_id: backend.id });
  s.mk("SPR-1-SERVER-SPARE");
  const others = hold("claude", 6);
  t.after(() => others.forEach((r) => r()));
  const r = await runWorker(s.opts());
  assert.equal(r.reason, "задач больше нет, выхожу");
  const runs = listRuns(s.db, { projectId: s.pid });
  assert.deepEqual(runs.map((x) => [x.task_id, x.engine, x.agent_id]), [["SPR-1-SERVER-SPARE", "codex", spare.id]]);
  const note = listEvents(s.db, s.pid, "SPR-1-SERVER-SPARE").find((e) => e.text.startsWith("Агент: "));
  assert.match(note!.text, /backend-codex/);
  assert.match(note!.text, /claude — все сессии заняты/);
  assert.deepEqual(s.waits, [], "запасной свободен — ждать нечего");
  assert.equal(engineSessions("codex"), 0);
});

test("запасной движок с адаптером, но probe «не установлен» до первой пробы: задача не берётся под него, исполнитель ждёт основной", async (t) => {
  const s = await setup(t);
  updateProject(s.db, s.pid, { agent_pick: "rotate" });
  const backend = getRoleByKey(s.db, "backend")!;
  insertAgent(s.db, { name: "backend-claude", role: "worker", engine: "claude", model: "sonnet", allowed_commands: [], role_id: backend.id });
  insertAgent(s.db, { name: "backend-codex", role: "worker", engine: "codex", model: "gpt", allowed_commands: [], role_id: backend.id });
  s.mk("SPR-1-SERVER-NOPROBE");
  const others = hold("claude", 6);
  t.after(() => others.forEach((r) => r()));
  const stats = { now: 0, max: 0, tasks: [] as string[] };
  const codex: EngineAdapter = { ...counting(stats), probe: () => Promise.resolve({ installed: false }) };
  const p = runWorker(s.opts({ engines: { claude: counting(s.stats), codex } }));
  await until(() => s.waits.length > 0);
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-NOPROBE")!.status, "new", "непоставленный codex задачу не забирает");
  assert.equal(engineSessions("codex"), 0, "сессия под непоставленный движок не занята");
  assert.match(s.waits[0]!, /ждёт движок claude: 6\/6/);
  const texts = listEvents(s.db, s.pid, "SPR-1-SERVER-NOPROBE").map((e) => e.text);
  assert.ok(!texts.some((x) => /взял в работу|ждёт движок/.test(x)), `задача не захватывалась и не возвращалась: ${texts.join(" | ")}`);
  others.forEach((r) => r());
  assert.equal((await p).reason, "задач больше нет, выхожу");
  assert.deepEqual(stats.tasks, [], "codex не запускался");
  assert.deepEqual(listRuns(s.db, { projectId: s.pid }).map((x) => x.engine), ["claude"]);
});

test("без запасного движка (выбор агента выключен) задача ждёт основной", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-SERVER-NOSPARE");
  const others = hold("claude", 6);
  const p = runWorker(s.opts());
  await until(() => s.waits.length > 0);
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-NOSPARE")!.status, "new");
  others.forEach((r) => r());
  assert.equal((await p).reason, "задач больше нет, выхожу");
  assert.equal(listRuns(s.db, { projectId: s.pid })[0]!.engine, "claude");
});

test("исполнитель дня: задача занятого движка ждёт, свободная идёт; набор доделан, затем выход", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-SERVER-CODEX", { engine: "codex" });
  s.mk("SPR-1-SERVER-FREE");
  s.mk("SPR-1-SERVER-OUTSIDE");
  const set = new Set(["SPR-1-SERVER-CODEX", "SPR-1-SERVER-FREE"]);
  const codex = hold("codex", 3);
  t.after(() => codex.forEach((r) => r()));
  let finished = false;
  const p = runWorker(s.opts({ name: "day-1", only: (x) => set.has(x.id) })).then((r) => {
    finished = true;
    return r;
  });
  await until(() => getTask(s.db, s.pid, "SPR-1-SERVER-FREE")!.status === "done" && s.waits.includes("ждёт движок codex: 3/3"));
  assert.equal(finished, false, "набор не доделан — не выходит");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-CODEX")!.status, "new");
  codex[0]!();
  const r = await p;
  assert.equal(r.reason, ONLY_DONE_REASON);
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-CODEX")!.status, "done");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-OUTSIDE")!.status, "new", "чужие задачи не берёт");
  assert.deepEqual(listRuns(s.db, { projectId: s.pid }).map((x) => [x.task_id, x.engine]), [
    ["SPR-1-SERVER-FREE", "claude"],
    ["SPR-1-SERVER-CODEX", "codex"],
  ]);
});

test("остановка во время ожидания движка — выход «остановлен», задача в new", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-SERVER-STOP");
  const others = hold("claude", 6);
  t.after(() => others.forEach((r) => r()));
  const ac = new AbortController();
  const p = runWorker(s.opts({ signal: ac.signal }));
  await until(() => s.waits.length > 0);
  ac.abort();
  assert.equal((await p).reason, "остановлен");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-STOP")!.status, "new");
  assert.equal(engineSessions("claude"), 6);
});

test("GET /api/runners: ждущий движок исполнитель — причина «ждёт движок claude: 6/6» в reason и в X-Sheberhana-Waiting", async (t) => {
  const s = await setup(t);
  const TOKEN = "t".repeat(32);
  const headers = { authorization: `Bearer ${TOKEN}` };
  const fake = createFakeAdapter({ delayMs: 10 });
  const app = buildApp({ db: s.db, token: TOKEN, version: "1.0.0", engines: { fake, claude: fake }, pollMs: 20 });
  const others = hold("claude", 6);
  t.after(async () => {
    others.forEach((r) => r());
    await app.close();
  });
  s.mk("SPR-1-SERVER-API");
  const started = await app.inject({ method: "POST", url: `/api/projects/${s.pid}/runners`, headers, payload: { count: 1 } });
  assert.equal(started.statusCode, 201);
  let res = await app.inject({ method: "GET", url: "/api/runners", headers });
  for (let i = 0; i < 200 && !res.headers["x-sheberhana-waiting"]; i++) {
    await new Promise((r) => setTimeout(r, 10));
    res = await app.inject({ method: "GET", url: "/api/runners", headers });
  }
  assert.equal(decodeURIComponent(String(res.headers["x-sheberhana-waiting"])), "ждёт движок claude: 6/6");
  const list = res.json() as { alive: boolean; reason?: string; idle: boolean }[];
  assert.equal(list.length, 1);
  assert.equal(list[0]!.alive, true);
  assert.equal(list[0]!.reason, "ждёт движок claude: 6/6");
  others.forEach((r) => r());
  await until(() => getTask(s.db, s.pid, "SPR-1-SERVER-API")!.status === "done");
});

test("engineHold.move: перенос на другой движок отпускает старую сессию и занимает новую; тот же — ничего; с базой занятый не берёт", () => {
  const db = openDb(":memory:");
  setSetting(db, "engine_concurrency", JSON.stringify({ claude: 6, codex: 1 }));
  const h = engineHold("claude");
  assert.deepEqual([engineSessions("claude"), engineSessions("codex")], [1, 0]);
  assert.equal(h.move("claude", db), null);
  assert.equal(engineSessions("claude"), 1, "тот же движок — без изменений");
  const freed: string[] = [];
  const off = onEngineFree((e) => freed.push(e));
  assert.equal(h.move("codex", db), null);
  assert.equal(h.engine, "codex");
  assert.deepEqual([engineSessions("claude"), engineSessions("codex")], [0, 1]);
  assert.deepEqual(freed, ["claude"], "старая сессия освобождена с событием");
  // codex теперь 1/1: ещё одну сессию на него не переносим
  const h2 = engineHold("claude");
  assert.equal(h2.move("codex", db), "ждёт движок codex: 1/1");
  assert.equal(h2.engine, "claude", "занятый движок — сессия осталась прежней");
  assert.deepEqual([engineSessions("claude"), engineSessions("codex")], [1, 1]);
  h.release();
  h.release();
  h2.release();
  off();
  assert.equal(engineSessions(), 0, "отпускается сессия нового движка, повторно — ничего");
});

test("waitEngineFree: без освобождений возвращается по опросу", async () => {
  const t0 = Date.now();
  await waitEngineFree(new AbortController().signal, 30);
  assert.ok(Date.now() - t0 >= 25);
});

test("startableEngine: агент исполнителя и возврат PR не переключаются на запасной движок", async (t) => {
  const s = await setup(t);
  updateProject(s.db, s.pid, { agent_pick: "rotate" });
  const backend = getRoleByKey(s.db, "backend")!;
  const onClaude = insertAgent(s.db, { name: "b-claude", role: "worker", engine: "claude", allowed_commands: [], role_id: backend.id });
  const onCodex = insertAgent(s.db, { name: "b-codex", role: "worker", engine: "codex", allowed_commands: [], role_id: backend.id });
  const task = s.mk("SPR-1-SERVER-PIN");
  const src = { db: s.db, pid: s.pid, runnerEngine: "claude" };
  const claude = hold("claude", 6);
  t.after(() => claude.forEach((r) => r()));
  assert.equal(startableEngine(src, task), "codex", "безымянный — на запасной");
  assert.equal(startableEngine({ ...src, agent: onClaude }, task), null, "агент исполнителя ждёт свой движок");
  // возврат PR без прежнего агента — основной движок, без переключения
  const back = updateTask(s.db, s.pid, task.id, { pr_return_owner: "w1" });
  assert.equal(startableEngine(src, back), null);
  // прежний агент на codex: возврат продолжает его, даже когда claude свободен
  insertRun(s.db, { project_id: s.pid, task_id: task.id, agent: "w1", agent_id: onCodex.id, role: "worker", engine: "codex", started: "2026-11-30 10:00:00" });
  claude.forEach((r) => r());
  assert.equal(startableEngine(src, back), "codex");
  const codex = hold("codex", 3);
  t.after(() => codex.forEach((r) => r()));
  assert.equal(startableEngine(src, back), null, "codex занят — ждёт, на свободный claude не уходит");
});

test("возврат PR прежнего агента на занятом движке: исполнитель ждёт, сессий сверх предела нет; освобождение — тот же агент", async (t) => {
  const s = await setup(t);
  const backend = getRoleByKey(s.db, "backend")!;
  const onCodex = insertAgent(s.db, { name: "b-codex", role: "worker", engine: "codex", allowed_commands: [], role_id: backend.id });
  const task = s.mk("SPR-1-SERVER-PRBACK");
  updateTask(s.db, s.pid, task.id, { pr_return_owner: "w1" });
  const prev = insertRun(s.db, { project_id: s.pid, task_id: task.id, agent: "w1", agent_id: onCodex.id, role: "worker", engine: "codex", started: "2026-11-30 10:00:00" });
  const codex = hold("codex", 3);
  t.after(() => codex.forEach((r) => r()));
  const p = runWorker(s.opts());
  await until(() => s.waits.includes("ждёт движок codex: 3/3"));
  assert.equal(getTask(s.db, s.pid, task.id)!.status, "new");
  assert.equal(s.stats.tasks.length, 0);
  assert.equal(engineSessions("codex"), 3);
  codex[0]!();
  assert.equal((await p).reason, "задач больше нет, выхожу");
  const runs = listRuns(s.db, { projectId: s.pid }).filter((r) => r.id !== prev.id);
  assert.deepEqual(runs.map((r) => [r.engine, r.agent_id]), [["codex", onCodex.id]]);
  assert.equal(s.stats.max, 1);
});

test("с проверкой: проверяющий занимает сессию движка на время запуска и отпускает её после", async (t) => {
  const s = await setup(t);
  const others = hold("claude", 2);
  t.after(() => others.forEach((r) => r()));
  const seen: [string, number][] = [];
  const fake = createFakeAdapter({ delayMs: 20 });
  const spy: EngineAdapter = {
    name: "fake",
    probe: fake.probe!,
    async *run(job) {
      seen.push([job.role ?? "", engineSessions("claude")]);
      yield* fake.run(job);
    },
  };
  s.mk("SPR-1-SERVER-REVIEW");
  const r1 = await runWorker(s.opts({ review: true, engines: { claude: spy } }));
  assert.equal(r1.reason, "на проверке ждут задачи, проверить некому: нужен ещё исполнитель. Выхожу");
  assert.equal(engineSessions("claude"), 2, "сессия автора отпущена");
  const r2 = await runWorker(s.opts({ review: true, name: "w2", engines: { claude: spy } }));
  assert.equal(r2.reason, "задач больше нет, выхожу");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-REVIEW")!.status, "done");
  assert.deepEqual(seen, [
    ["worker", 3],
    ["reviewer", 3],
  ], "во время запуска проверки занята ещё одна сессия claude");
  assert.equal(engineSessions("claude"), 2, "сессия проверяющего отпущена после запуска");
});

test("цикл агента: задача только на занятом движке агента — ждёт, не выходит и не захватывает; освобождение — делает", async (t) => {
  const s = await setup(t);
  const backend = getRoleByKey(s.db, "backend")!;
  const agent = insertAgent(s.db, { name: "dev-codex", role: "worker", engine: "codex", allowed_commands: [], role_id: backend.id });
  s.mk("SPR-1-SERVER-AGENT");
  const before = listEvents(s.db, s.pid, "SPR-1-SERVER-AGENT").length;
  const codex = hold("codex", 3);
  t.after(() => codex.forEach((r) => r()));
  let finished = false;
  const p = runWorker(s.opts({ name: "dev-codex", agent })).then((r) => {
    finished = true;
    return r;
  });
  await until(() => s.waits.includes("ждёт движок codex: 3/3"));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(finished, false);
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-AGENT")!.status, "new");
  assert.equal(listEvents(s.db, s.pid, "SPR-1-SERVER-AGENT").length, before, "не захватывал");
  codex[0]!();
  assert.equal((await p).reason, "задач больше нет, выхожу");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-AGENT")!.status, "done");
  assert.deepEqual(listRuns(s.db, { projectId: s.pid }).map((r) => [r.engine, r.agent_id]), [["codex", agent.id]]);
});
