import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { Agent, ModelTier } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { insertAgent, insertModel } from "../src/db/agents.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { insertRun } from "../src/db/runs.ts";
import { getTask } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { nowSecond } from "../src/core/time.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { PICK_MEMORY_MS, pickHistory, rememberPick } from "../src/runner/pick-agent.ts";
import { pickFor } from "../src/runner/worker-claim.ts";
import type { WorkerCtx } from "../src/runner/worker-context.ts";

// Исполнители, выбирающие агента одновременно: выбор видит соседние выборы до записи запуска (SPR-67).

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/nonexistent/sheber-pick-race" }), "2026-11-25 10:00");
  updateProject(db, p.id, { agent_pick: "rotate" });
  const board = createBoard({ db, bus: new EventBus() });
  const model = (id: string, tier: ModelTier) =>
    insertModel(db, { provider: "fake", model_id: id, engine: "fake", name: id, tier, connection: "cli", price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 });
  model("fable", "strong");
  model("opus", "strong");
  model("sonnet", "mid");
  const agent = (name: string, role: Agent["role"], roleKey: string, m: string) =>
    insertAgent(db, { name, role, engine: "fake", model: m, allowed_commands: [], role_id: getRoleByKey(db, roleKey)!.id });
  const lines: string[] = [];
  const ctx = {
    db,
    board,
    pid: p.id,
    agent: undefined,
    project: p,
    opts: { engines: { fake: createFakeAdapter() }, log: (l: string) => lines.push(l) },
    probes: new Map<string, boolean>(),
    activeHit: () => undefined,
  } as unknown as WorkerCtx;
  const mk = (id: string, complexity?: "easy" | "normal" | "hard") =>
    board.create(p.id, CreateTaskSchema.parse({ id, title: id, ...(complexity ? { complexity } : {}) }));
  const ruled = { engine: "fake", source: "engine", reason: "тест" } as unknown as Parameters<typeof pickFor>[3];
  const pick = async (kind: "worker" | "reviewer", id: string) => (await pickFor(ctx, kind, getTask(db, p.id, id) ?? mk(id), ruled, "normal"))?.id;
  const run = (task: string, agentId: number, started: string, role: "worker" | "reviewer" = "worker") =>
    insertRun(db, { project_id: p.id, task_id: task, agent: "dev-1", agent_id: agentId, role, engine: "fake", started });
  return { db, board, pid: p.id, agent, mk, pick, run, lines };
}

test("два выбора подряд без записи запусков: второй берёт другого агента той же роли (Fable → Opus/Sonnet)", async () => {
  const s = setup();
  const fable = s.agent("frontend-fable", "worker", "frontend", "fable");
  const opus = s.agent("frontend-opus", "worker", "frontend", "opus");
  const sonnet = s.agent("frontend-sonnet", "worker", "frontend", "sonnet");
  s.mk("SPR-1-WEB-CHAT");
  s.mk("SPR-1-WEB-LAYOUT");
  s.mk("SPR-1-WEB-THIRD");
  s.mk("SPR-1-WEB-FOURTH");
  // запусков в runs нет — как у пачки исполнителей в первые секунды
  const picked = [await s.pick("worker", "SPR-1-WEB-CHAT"), await s.pick("worker", "SPR-1-WEB-LAYOUT"), await s.pick("worker", "SPR-1-WEB-THIRD")];
  assert.deepEqual(picked, [fable.id, opus.id, sonnet.id]);
  // все трое уже брали — очередь пошла по кругу
  assert.equal(await s.pick("worker", "SPR-1-WEB-FOURTH"), fable.id);
});

test("выбор, чей запуск записан, учитывается один раз и не сдвигает очередь", async () => {
  const s = setup();
  const a = s.agent("backend-opus", "worker", "backend", "opus");
  const b = s.agent("backend-sonnet", "worker", "backend", "sonnet");
  s.mk("SPR-1-SERVER-A");
  s.mk("SPR-1-SERVER-B");
  s.mk("SPR-1-SERVER-C");
  assert.equal(await s.pick("worker", "SPR-1-SERVER-A"), a.id);
  s.run("SPR-1-SERVER-A", a.id, nowSecond());
  assert.equal(pickHistory(s.db, "worker").length, 1, "выбор и его запуск — одна запись");
  assert.equal(await s.pick("worker", "SPR-1-SERVER-B"), b.id);
  s.run("SPR-1-SERVER-B", b.id, nowSecond());
  assert.deepEqual(
    pickHistory(s.db, "worker").map((h) => h.agent_id),
    [a.id, b.id],
  );
  assert.equal(await s.pick("worker", "SPR-1-SERVER-C"), a.id);
});

test("pickHistory: выбор снимает только запуск того же агента, проекта и задачи, начатый не раньше выбора", () => {
  const s = setup();
  const a = s.agent("x", "worker", "backend", "opus");
  const b = s.agent("y", "worker", "backend", "sonnet");
  s.mk("SPR-1-SERVER-A");
  s.mk("SPR-1-SERVER-B");
  const t = new Date("2026-12-05T10:00:00");
  const at = (sec: number) => nowSecond(new Date(t.getTime() + sec * 1000));
  rememberPick(s.db, "worker", { agent_id: a.id, project_id: s.pid, task_id: "SPR-1-SERVER-A" }, t);
  s.run("SPR-1-SERVER-A", a.id, at(-60)); // раньше выбора — прежний запуск
  s.run("SPR-1-SERVER-B", a.id, at(5)); // другая задача
  s.run("SPR-1-SERVER-A", b.id, at(6)); // другой агент
  const now = new Date(t.getTime() + 10_000);
  assert.deepEqual(
    pickHistory(s.db, "worker", now).map((h) => h.agent_id),
    [a.id, a.id, a.id, b.id],
    "выбор на своём месте между прежним запуском и новыми",
  );
  s.run("SPR-1-SERVER-A", a.id, at(0)); // запуск в ту же секунду, что выбор
  assert.equal(pickHistory(s.db, "worker", now).length, 4);
  // и выбор ушёл из памяти: повторный вызов не возвращает его
  assert.equal(pickHistory(s.db, "worker", now).length, 4);
});

test("pickHistory: внутри одной секунды — после запусков и в порядке выбора; сложность без задачи — normal", () => {
  const s = setup();
  const a = s.agent("x", "worker", "backend", "opus");
  const b = s.agent("y", "worker", "backend", "sonnet");
  const c = s.agent("z", "worker", "backend", "fable");
  s.mk("SPR-1-SERVER-A", "hard");
  const t = new Date("2026-12-05T10:00:00");
  s.run("SPR-1-SERVER-A", a.id, nowSecond(t));
  rememberPick(s.db, "worker", { agent_id: c.id, complexity: "easy", project_id: s.pid, task_id: "SPR-1-SERVER-X" }, new Date(t.getTime() + 300));
  rememberPick(s.db, "worker", { agent_id: b.id, complexity: null, project_id: s.pid, task_id: "SPR-1-SERVER-Y" }, new Date(t.getTime() + 600));
  assert.deepEqual(pickHistory(s.db, "worker", new Date(t.getTime() + 1000)), [
    { agent_id: a.id, complexity: "hard" },
    { agent_id: c.id, complexity: "easy" },
    { agent_id: b.id, complexity: "normal" },
  ]);
  // запуск позже — после выборов
  s.run("SPR-1-SERVER-A", c.id, nowSecond(new Date(t.getTime() + 2000)));
  assert.deepEqual(
    pickHistory(s.db, "worker", new Date(t.getTime() + 3000)).map((h) => h.agent_id),
    [a.id, c.id, b.id, c.id],
  );
});

test("pickHistory: выбор старше 15 минут не учитывается", () => {
  const s = setup();
  const a = s.agent("x", "worker", "backend", "opus");
  const b = s.agent("y", "worker", "backend", "sonnet");
  const now = new Date("2026-12-05T10:00:00");
  rememberPick(s.db, "worker", { agent_id: a.id, project_id: s.pid, task_id: "T-OLD" }, new Date(now.getTime() - PICK_MEMORY_MS - 1000));
  rememberPick(s.db, "worker", { agent_id: b.id, project_id: s.pid, task_id: "T-NEW" }, new Date(now.getTime() - PICK_MEMORY_MS + 1000));
  assert.equal(PICK_MEMORY_MS, 15 * 60_000);
  assert.deepEqual(pickHistory(s.db, "worker", now).map((h) => h.agent_id), [b.id]);
  // ушедший не возвращается и при более раннем now
  assert.deepEqual(pickHistory(s.db, "worker", new Date(now.getTime() - 60_000)).map((h) => h.agent_id), [b.id]);
});

test("проверяющие: два выбора подряд — разные агенты devlead; память ролей запуска и баз раздельна", async () => {
  const s = setup();
  const j1 = s.agent("devlead-opus", "reviewer", "devlead", "opus");
  const j2 = s.agent("devlead-sonnet", "reviewer", "devlead", "sonnet");
  const w = s.agent("backend-opus", "worker", "backend", "opus");
  s.mk("SPR-1-SERVER-A");
  s.mk("SPR-1-SERVER-B");
  assert.equal(await s.pick("reviewer", "SPR-1-SERVER-A"), j1.id);
  assert.equal(await s.pick("reviewer", "SPR-1-SERVER-B"), j2.id);
  assert.deepEqual(pickHistory(s.db, "reviewer").map((h) => h.agent_id), [j1.id, j2.id]);
  assert.deepEqual(pickHistory(s.db, "worker"), []);
  // проверка записана — выбор не задваивается
  s.run("SPR-1-SERVER-A", j1.id, nowSecond(), "reviewer");
  assert.deepEqual(pickHistory(s.db, "reviewer").map((h) => h.agent_id).sort((x, y) => x - y), [j1.id, j2.id]);
  assert.equal(await s.pick("worker", "SPR-1-SERVER-A"), w.id);
  // другая база выборов этой не видит
  const other = setup();
  assert.deepEqual(pickHistory(other.db, "reviewer"), []);
});

test("без агента (режим off) выбор не запоминается", async () => {
  const s = setup();
  updateProject(s.db, s.pid, { agent_pick: "off" });
  s.agent("backend-opus", "worker", "backend", "opus");
  s.mk("SPR-1-SERVER-A");
  assert.equal(await s.pick("worker", "SPR-1-SERVER-A"), undefined);
  assert.deepEqual(pickHistory(s.db, "worker"), []);
});
