import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { listRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { taskWorktree } from "../src/git/worktree.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

// Настройка рабочей копии (project.setup) в цикле исполнителя: остановка посреди неё и свежая настройка проекта.

async function setup(t: { after: (fn: () => void) => void }, projectSetup: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-setup-")));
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
  const p = insertProject(
    db,
    CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", setup: projectSetup }),
    "2026-11-27 10:00",
  );
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pid = p.id;
  const mk = (id: string) => board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  const opts = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
    db,
    board,
    bus,
    projectId: pid,
    name: "w1",
    engine: "fake",
    engines: { fake: createFakeAdapter({ delayMs: 10 }) },
    review: false,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    log: () => {},
    ...extra,
  });
  return { root, repo, db, pid, board, mk, opts };
}

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

test("остановка посреди зависшей настройки: исполнитель выходит за секунды, задача в new, процессы погашены", async (t) => {
  const pidFileName = "setup-g.pid";
  const s0 = await setup(t, "true");
  const pidFile = path.join(s0.root, pidFileName);
  updateProject(s0.db, s0.pid, { setup: `sleep 600 & echo $! > ${pidFile}; wait` });
  s0.mk("SPR-1-A-ONE");
  const ac = new AbortController();
  const p = runWorker(s0.opts({ signal: ac.signal }));
  for (let i = 0; i < 500 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(fs.existsSync(pidFile), "настройка запущена");
  const t0 = Date.now();
  ac.abort();
  const r = await p;
  assert.ok(Date.now() - t0 < 5000, "остановка за секунды");
  assert.equal(r.reason, "остановлен");
  const task = getTask(s0.db, s0.pid, "SPR-1-A-ONE")!;
  assert.equal(task.status, "new");
  assert.equal(task.hold_reason ?? "", "");
  const texts = listEvents(s0.db, s0.pid, "SPR-1-A-ONE").map((e) => `${e.who} · ${e.text}`);
  assert.ok(texts.includes("sheber · возвращена в new: исполнитель w1 остановлен"));
  assert.equal(listRuns(s0.db, { projectId: s0.pid }).length, 0, "движок не запускался");
  assert.equal(fs.existsSync(taskWorktree(s0.repo, "SPR-1-A-ONE")), false, "недонастроенная копия убрана");
  const g = Number(fs.readFileSync(pidFile, "utf8"));
  for (let i = 0; i < 40 && !gone(g); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(gone(g), "внук настройки погашен");
});

test("правка setup проекта между задачами доходит до уже запущенного исполнителя", async (t) => {
  const s = await setup(t, "true");
  // отметка настройки — вне копии, иначе копия грязная и done не закроет задачу
  const log = path.join(s.root, "setup.log");
  const line = (v: string) => `echo "${v} $(basename "$PWD")" >> ${log}`;
  updateProject(s.db, s.pid, { setup: line("v1") });
  s.mk("SPR-1-A-ONE");
  s.mk("SPR-1-B-ONE");
  const order: string[] = [];
  const logs: string[] = [];
  const r = await runWorker(
    s.opts({
      log: (line) => logs.push(line),
      onDone: async (id) => {
        order.push(id);
        // владелец поправил проект, пока исполнитель работал
        if (order.length === 1) updateProject(s.db, s.pid, { setup: line("v2") });
      },
    }),
  );
  assert.equal(r.reason, "задач больше нет, выхожу");
  assert.deepEqual(order, ["SPR-1-A-ONE", "SPR-1-B-ONE"]);
  assert.equal(logs.filter((line) => /^подготовка рабочей копии: \d+\.\d{2} с$/.test(line)).length, 2);
  assert.equal(fs.readFileSync(log, "utf8"), "v1 SPR-1-A-ONE\nv2 SPR-1-B-ONE\n");
});

test("сбой setup: задача на паузе с причиной, движок не запущен; после правки команды и снятия паузы setup проходит заново", async (t) => {
  const s = await setup(t, "echo 'composer: boom' >&2; exit 3");
  s.mk("SPR-1-A-ONE");
  const logs: string[] = [];
  const r1 = await runWorker(s.opts({ log: (l) => logs.push(l) }));
  assert.equal(r1.reason, "задач больше нет, выхожу");
  const held = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(held.status, "hold");
  assert.match(held.hold_reason ?? "", /не удалось подготовить рабочую копию: composer: boom/);
  assert.match(held.hold_reason ?? "", /настройках проекта и сними паузу/);
  assert.equal(listRuns(s.db, { projectId: s.pid }).length, 0, "движок не запускался");
  assert.equal(fs.existsSync(taskWorktree(s.repo, "SPR-1-A-ONE")), false, "недонастроенная копия убрана");
  assert.ok(logs.some((l) => l.includes("не удалось подготовить рабочую копию")));

  // владелец поправил setup и снял паузу: подготовка создаёт имитацию vendor/bin/phpunit до движка
  updateProject(s.db, s.pid, { setup: "mkdir -p vendor/bin && echo x > vendor/bin/phpunit" });
  s.board.resume(s.pid, "SPR-1-A-ONE");
  const seen: boolean[] = [];
  const fake = createFakeAdapter({ delayMs: 10 });
  const engine = {
    ...fake,
    run: (job: Parameters<typeof fake.run>[0]) => {
      seen.push(fs.existsSync(path.join(job.cwd, "vendor/bin/phpunit")));
      return fake.run(job);
    },
  };
  await runWorker(s.opts({ engines: { fake: engine } }));
  assert.deepEqual(seen, [true], "движок запущен один раз, когда подготовка уже прошла");
});

test("таймаут setup тоже ставит паузу без запуска движка", async (t) => {
  const s = await setup(t, "true");
  s.mk("SPR-1-A-ONE");
  const { ensureTaskWorktree } = await import("../src/git/worktree.ts");
  const r = await ensureTaskWorktree(s.repo, "SPR-1-A-ONE", { setup: "sleep 5", setupTimeoutMs: 100 });
  assert.match(r.setupError ?? "", /не уложилась/);
  assert.equal(fs.existsSync(r.path), false, "свежая копия после таймаута убрана самой подготовкой");
  updateProject(s.db, s.pid, { setup: "exit 1" });
  await runWorker(s.opts());
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "hold");
  assert.equal(listRuns(s.db, { projectId: s.pid }).length, 0);
});
