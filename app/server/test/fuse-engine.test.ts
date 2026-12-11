import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { Runner, Task } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { engineFaulty, listEngineFaults } from "../src/db/engine-faults.ts";
import { getFuse } from "../src/db/fuse.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { insertRun } from "../src/db/runs.ts";
import { listEvents } from "../src/db/tasks.ts";
import { createAutoStart } from "../src/runner/autostart.ts";

// Предохранитель останавливает только сбойный движок: две одинаковые движковые паузы подряд на одном движке
// помечают движок на 2 часа, project_fuse не пишется, автоплей берёт задачи других движков.

const WT = (id: string) => `не удалось создать worktree /x/${id}: fatal: boom`;
const NOT_STARTED = (e: string) => `движок ${e} не запустился (код 1): model not supported`;

function fakePool() {
  const runners: Runner[] = [];
  const calls: string[] = [];
  return {
    calls,
    onKick: () => () => {},
    list: (pid: number) => runners.filter((r) => r.project_id === pid),
    startOnly(pid: number, req: { only: (t: Task) => boolean; prefix?: string }) {
      const name = `${req.prefix ?? "day"}-${calls.length + 1}`;
      calls.push(name);
      runners.push({ project_id: pid, name, task_id: null, alive: true, idle: false, since: "2026-12-06 10:00:00" });
      return { name, finished: Promise.resolve("") };
    },
  };
}

const live = new Set<{ dispose(): void }>();
afterEach(() => {
  for (const x of live) x.dispose();
  live.clear();
});

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/sheber-fuse-engine" }), "2026-12-06 10:00").id;
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pool = fakePool();
  const auto = createAutoStart({ db, bus, board, pool });
  live.add(auto);
  const make = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`], ...extra }));
  /** Задача упала с паузой reason; engine — движок её последнего запуска (null — запусков не было). */
  const fail = (id: string, reason: string, engine: string | null = "codex") => {
    make(id);
    board.take(pid, id, "auto-1");
    if (engine) insertRun(db, { project_id: pid, task_id: id, agent: "auto-1", role: "worker", engine, started: "2026-12-06 10:01:00" });
    board.hold(pid, id, reason, "auto");
  };
  return { db, pid, board, pool, auto, make, fail };
}

test("две паузы «движок не запустился» на одном движке: пометка движка на 2 ч, project_fuse нет, заметка от fuse", () => {
  const s = setup();
  s.fail("SPR-1-T-A", NOT_STARTED("codex"));
  assert.equal(engineFaulty(s.db, "codex"), false, "одна пауза — ещё не подряд");
  s.fail("SPR-1-T-B", NOT_STARTED("codex"));
  assert.equal(getFuse(s.db, s.pid), null);
  assert.equal(engineFaulty(s.db, "codex"), true);
  assert.equal(engineFaulty(s.db, "claude"), false);
  const f = listEngineFaults(s.db)[0]!;
  assert.equal(f.engine, "codex");
  assert.equal(f.model, undefined, "помечен движок целиком, без модели");
  const hours = (Date.parse(f.until.replace(" ", "T")) - Date.parse(f.time.replace(" ", "T"))) / 3600_000;
  assert.equal(hours, 2);
  const note = listEvents(s.db, s.pid, "SPR-1-T-B").at(-1)!;
  assert.equal(note.who, "fuse");
  assert.match(note.text, /движок codex помечен сбойным на 2 ч/);
});

test("движок берётся из последнего запуска: «молчал N мин» на одном движке складывается, на разных — нет", () => {
  const s = setup();
  s.fail("SPR-1-T-A", "молчал 25 мин", "codex");
  s.fail("SPR-1-T-B", "молчал 30 мин", "claude");
  assert.equal(engineFaulty(s.db, "codex"), false);
  assert.equal(engineFaulty(s.db, "claude"), false);
  assert.equal(getFuse(s.db, s.pid), null, "разные движки подряд не складываются");
  s.fail("SPR-1-T-C", "молчал 10 мин", "claude");
  assert.equal(engineFaulty(s.db, "claude"), true);
  assert.equal(engineFaulty(s.db, "codex"), false);
  assert.equal(getFuse(s.db, s.pid), null);
});

test("движок не определился (запусков нет) — прежний проектный предохранитель", () => {
  const s = setup();
  s.fail("SPR-1-T-A", "молчал 25 мин", null);
  s.fail("SPR-1-T-B", "молчал 25 мин", null);
  assert.ok(getFuse(s.db, s.pid));
  assert.equal(listEngineFaults(s.db).length, 0);
});

test("проектная причина (worktree) — прежний project_fuse, движок не помечается", () => {
  const s = setup();
  s.fail("SPR-1-T-A", WT("SPR-1-T-A"));
  s.fail("SPR-1-T-B", WT("SPR-1-T-B"));
  assert.ok(getFuse(s.db, s.pid));
  assert.equal(listEngineFaults(s.db).length, 0);
});

test("автоплей: задача сбойного движка не запускается, задача другого движка — запускается; project_fuse нет", () => {
  const s = setup();
  updateProject(s.db, s.pid, { auto_start: true });
  s.fail("SPR-1-T-A", NOT_STARTED("codex"));
  s.fail("SPR-1-T-B", NOT_STARTED("codex"));
  assert.equal(engineFaulty(s.db, "codex"), true);
  for (const r of s.pool.list(s.pid)) r.alive = false;
  const before = s.pool.calls.length;
  s.make("SPR-1-T-C", { engine: "codex" });
  assert.equal(s.auto.kick(s.pid), 0, "единственная задача на сбойном движке не запускается");
  assert.equal(s.pool.calls.length, before);
  s.make("SPR-1-T-D", { engine: "claude" });
  // создание задачи само зовёт автоплей по событию: исполнитель уже поднят
  assert.equal(s.pool.calls.length, before + 1, "задача на другом движке запускается");
  assert.equal(getFuse(s.db, s.pid), null);
});
