import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, DEFAULT_RELIABILITY_SETTINGS, EngineReliabilitySchema } from "@sheberhana/shared";
import type { EngineReliability, ReliabilitySettings, Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addEvent, getTask, insertTask } from "../src/db/tasks.ts";
import { finishRun, getRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { classifyRun, engineReliability, isUnreliable } from "../src/routing/reliability.ts";

type Db = ReturnType<typeof openDb>;
const T0 = "2026-11-25 10:00";

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-rel" }), T0).id;
  return { db, pid };
}

function ensureTask(db: Db, pid: number, id: string): void {
  if (getTask(db, pid, id)) return;
  const task: Task = {
    id, project_id: pid, title: "Заголовок", sprint: 9, area: "SERVER", priority: "P1", status: "new",
    branch: `task/${id}`, scope: [], depends_on: [], check: "", cost: 0, tokens: 0, returns: 0, created: T0, updated: T0,
  };
  insertTask(db, task, "");
}

interface RunOpts {
  task?: string;
  engine?: string;
  model?: string | null;
  role?: "worker" | "reviewer";
  started?: string;
  finished?: string | null;
  status?: string;
  usage?: string | null;
  /** События без run_id, во время finished (по минутам). */
  events?: string[];
  /** События, привязанные к запуску через run_id. */
  linked?: string[];
}

let seq = 0;
function addRun(db: Db, pid: number, o: RunOpts = {}): number {
  const task = o.task ?? `SPR-1-SERVER-T${++seq}`;
  ensureTask(db, pid, task);
  const started = o.started ?? "2026-11-25 10:00:00";
  const r = insertRun(db, {
    project_id: pid, task_id: task, agent: "auto-1", role: o.role ?? "worker", engine: o.engine ?? "claude",
    ...(o.model === null ? {} : { model: o.model ?? "opus" }), started,
  });
  for (const text of o.linked ?? []) addEvent(db, pid, task, started.slice(0, 16), "sheber", text, "note", r.id);
  if (o.finished !== null) {
    const finished = o.finished ?? "2026-11-25 10:01:00";
    finishRun(db, r.id, { finished, status: o.status ?? "ok", exit_code: 0, seconds: 60 });
    for (const text of o.events ?? []) addEvent(db, pid, task, finished.slice(0, 16), "sheber", text);
  }
  if (o.usage !== null) {
    insertUsage(db, { run_id: r.id, status: o.usage ?? "success", turns: 1, input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m" });
  }
  return r.id;
}

const cls = (db: Db, id: number) => classifyRun(db, getRun(db, id)!);
const settings = (s: Partial<ReliabilitySettings> = {}): ReliabilitySettings => ({ ...DEFAULT_RELIABILITY_SETTINGS, overrides: {}, ...s });
const row = (list: EngineReliability[], engine: string, model: string) => list.find((r) => r.engine === engine && r.model === model);

const QUIT = "auto-1 завершился, не закрыв задачу";

test("каждый вид сбоя распознаётся по журналу и расходу", () => {
  const { db, pid } = setup();
  assert.equal(cls(db, addRun(db, pid, { events: [QUIT] })), "quit");
  assert.equal(cls(db, addRun(db, pid, { events: [`${QUIT} — повтор на codex`] })), "quit");
  assert.equal(cls(db, addRun(db, pid, { status: "error", usage: null, events: ["движок claude не запустился (код 1): The 'x' model is not supported"] })), "start");
  assert.equal(cls(db, addRun(db, pid, { engine: "antigravity", status: "error", usage: null, events: ["движок antigravity не запустился (код 3): There was a network issue"] })), "network");
  assert.equal(cls(db, addRun(db, pid, { status: "error", usage: null, events: ["движок claude не запустился (код 1): getaddrinfo ENOTFOUND api"] })), "network");
  assert.equal(cls(db, addRun(db, pid, { status: "error", usage: null })), "start", "error без событий и без usage — сбой старта");
  assert.equal(cls(db, addRun(db, pid, { status: "error", events: ["зацикливание: 3 раза подряд один и тот же вызов без правок файлов (Read)"] })), "stuck");
  assert.equal(cls(db, addRun(db, pid, { usage: "error_max_turns" })), "max_turns");
  assert.equal(
    cls(db, addRun(db, pid, { events: [`${QUIT}: упёрся в потолок ходов (80), работа в рабочей копии сохранена — подними max_turns`] })),
    "max_turns",
    "потолок ходов сильнее выхода без закрытия",
  );
  assert.equal(cls(db, addRun(db, pid, { status: "error" })), "ok", "error с usage и без событий — не сбой старта");
  assert.equal(cls(db, addRun(db, pid)), "ok");
  db.close();
});

test("лимит своего движка и остановка — не сбой; лимит чужого в строке выбора не мешает", () => {
  const { db, pid } = setup();
  assert.equal(cls(db, addRun(db, pid, { status: "error", usage: null, events: ["лимит движка claude исчерпан до 2026-11-25 15:00"] })), "limit");
  assert.equal(cls(db, addRun(db, pid, { status: "stopped", events: [QUIT] })), "stopped");
  assert.equal(cls(db, addRun(db, pid, { events: ["исполнитель auto-1 остановлен"] })), "stopped");
  assert.equal(cls(db, addRun(db, pid, { events: ["пауза владельца: запуск auto-1 прерван"] })), "stopped");
  assert.equal(
    cls(db, addRun(db, pid, { linked: ["Агент: Opus — по роли; codex — лимит до 2026-11-25 12:00, пропущен"] })),
    "ok",
  );
  assert.equal(
    cls(db, addRun(db, pid, { events: ["лимит движка codex исчерпан до 2026-11-25 15:00", QUIT] })),
    "quit",
    "лимит другого движка не делает запуск лимитным",
  );
  const list = engineReliability(db, settings());
  assert.deepEqual(row(list, "claude", "opus")!.runs, 2, "лимит и остановки не входят в число запусков");
  db.close();
});

test("окно событий: позже конца + 2 минуты не в счёт, сбой следующего запуска не приписывается прошлому", () => {
  const { db, pid } = setup();
  assert.equal(cls(db, addRun(db, pid, { finished: "2026-11-25 10:01:00", events: [] })), "ok");
  const late = addRun(db, pid, { task: "SPR-1-SERVER-LATE", finished: "2026-11-25 10:01:30" });
  addEvent(db, pid, "SPR-1-SERVER-LATE", "2026-11-25 10:04", "sheber", QUIT);
  assert.equal(cls(db, late), "ok");
  const edge = addRun(db, pid, { task: "SPR-1-SERVER-EDGE", finished: "2026-11-25 10:01:30" });
  addEvent(db, pid, "SPR-1-SERVER-EDGE", "2026-11-25 10:03", "sheber", QUIT);
  assert.equal(cls(db, edge), "quit", "в пределах 2 минут после конца");
  // повтор в ту же минуту: зацикливание повтора — его, а не прошлого запуска (иначе прошлый стал бы stuck)
  const task = "SPR-1-SERVER-RETRY";
  const first = addRun(db, pid, { task, engine: "antigravity", started: "2026-11-25 10:00:00", finished: "2026-11-25 10:05:00", events: [`${QUIT} — повтор на claude`] });
  const second = addRun(db, pid, {
    task, engine: "claude", started: "2026-11-25 10:05:10", finished: "2026-11-25 10:05:40", status: "error",
    linked: ["Агент: Opus — повтор"], events: ["зацикливание: 3 раза подряд одинаковый провал «npm test» (код 1)"],
  });
  assert.equal(cls(db, first), "quit");
  assert.equal(cls(db, second), "stuck");
  db.close();
});

test("две модели одного движка считаются раздельно, строка движка — целиком", () => {
  const { db, pid } = setup();
  for (let i = 0; i < 5; i++) addRun(db, pid, { engine: "codex", model: "gpt-a", events: [QUIT] });
  for (let i = 0; i < 5; i++) addRun(db, pid, { engine: "codex", model: "gpt-b" });
  addRun(db, pid, { engine: "codex", model: null });
  const list = engineReliability(db, settings());
  for (const r of list) EngineReliabilitySchema.parse(r);
  const a = row(list, "codex", "gpt-a")!;
  const b = row(list, "codex", "gpt-b")!;
  const whole = row(list, "codex", "")!;
  assert.deepEqual([a.runs, a.failures, a.share, a.unreliable, a.source], [5, 5, 1, true, "auto"]);
  assert.deepEqual(a.kinds, { quit: 5 });
  assert.deepEqual([b.runs, b.failures, b.share, b.unreliable, b.source], [5, 0, 0, false, "auto"]);
  assert.deepEqual([whole.runs, whole.failures], [11, 5]);
  assert.equal(list.filter((r) => r.engine === "codex").length, 3, "запуск без модели — только в строке движка");
  assert.deepEqual(list.map((r) => `${r.engine}/${r.model}`), ["codex/", "codex/gpt-a", "codex/gpt-b"]);
  db.close();
});

test("серия без сбоев обрывается на последнем сбое; last_failure — последний сбой", () => {
  const { db, pid } = setup();
  addRun(db, pid);
  addRun(db, pid, { events: [QUIT], finished: "2026-11-25 10:01:00" });
  const t = "SPR-1-SERVER-LASTFAIL";
  addRun(db, pid, { task: t, status: "error", usage: null, finished: "2026-11-25 11:00:00", events: ["движок claude не запустился (код 2): bad"] });
  addRun(db, pid);
  addRun(db, pid, { status: "stopped" });
  addRun(db, pid);
  addRun(db, pid);
  const r = row(engineReliability(db, settings()), "claude", "opus")!;
  assert.equal(r.streak, 3, "остановка серию не рвёт и не считается");
  assert.equal(r.runs, 6);
  assert.deepEqual(r.last_failure, { time: "2026-11-25 11:00:00", kind: "start", task_id: t, text: "движок claude не запустился (код 2): bad" });
  db.close();
});

test("пустая база и только удачные: пусто; серия во всё окно", () => {
  const { db, pid } = setup();
  assert.deepEqual(engineReliability(db, settings()), []);
  for (let i = 0; i < 3; i++) addRun(db, pid);
  const r = row(engineReliability(db, settings()), "claude", "opus")!;
  assert.deepEqual([r.streak, r.failures, r.share, r.last_failure], [3, 0, 0, undefined]);
  db.close();
});

test("мало запусков — too_few и не ненадёжный, даже при всех сбоях", () => {
  const { db, pid } = setup();
  for (let i = 0; i < 4; i++) addRun(db, pid, { events: [QUIT] });
  const r = row(engineReliability(db, settings({ min_runs: 5 })), "claude", "opus")!;
  assert.deepEqual([r.runs, r.share, r.unreliable, r.source], [4, 1, false, "too_few"]);
  db.close();
});

test("порог: доля ровно на пороге — надёжный, выше — ненадёжный", () => {
  const { db, pid } = setup();
  addRun(db, pid, { events: [QUIT] });
  for (let i = 0; i < 3; i++) addRun(db, pid);
  const at = row(engineReliability(db, settings({ min_runs: 4, max_failure_share: 0.25 })), "claude", "opus")!;
  assert.deepEqual([at.share, at.unreliable, at.source], [0.25, false, "auto"]);
  const above = row(engineReliability(db, settings({ min_runs: 4, max_failure_share: 0.2 })), "claude", "opus")!;
  assert.deepEqual([above.unreliable, above.source], [true, "auto"]);
  db.close();
});

test("override сильнее порога в обе стороны; пометка без запусков видна строкой", () => {
  const { db, pid } = setup();
  for (let i = 0; i < 5; i++) addRun(db, pid, { events: [QUIT] });
  for (let i = 0; i < 5; i++) addRun(db, pid, { engine: "codex", model: "gpt-b" });
  const list = engineReliability(db, settings({ overrides: { "claude/opus": "reliable", "codex/gpt-b": "unreliable", "antigravity/": "unreliable" } }));
  assert.deepEqual([row(list, "claude", "opus")!.unreliable, row(list, "claude", "opus")!.source], [false, "override"]);
  assert.deepEqual([row(list, "codex", "gpt-b")!.unreliable, row(list, "codex", "gpt-b")!.source], [true, "override"]);
  const agy = row(list, "antigravity", "")!;
  assert.deepEqual([agy.runs, agy.unreliable, agy.source], [0, true, "override"]);
  assert.equal(row(list, "claude", "")!.source, "auto", "пометка пары не переносится на движок целиком");
  db.close();
});

test("окно берёт последние N учитываемых запусков", () => {
  const { db, pid } = setup();
  for (let i = 0; i < 5; i++) addRun(db, pid, { events: [QUIT] });
  for (let i = 0; i < 5; i++) addRun(db, pid);
  addRun(db, pid, { status: "stopped" });
  const r = row(engineReliability(db, settings({ window: 5 })), "claude", "opus")!;
  assert.deepEqual([r.runs, r.failures, r.streak], [5, 0, 5]);
  const wide = row(engineReliability(db, settings({ window: 6 })), "claude", "opus")!;
  assert.deepEqual([wide.runs, wide.failures, wide.streak], [6, 1, 5]);
  db.close();
});

test("идущие, проверяющие, без задачи и начатые позже now — не считаются", () => {
  const { db, pid } = setup();
  addRun(db, pid, { finished: null, usage: null });
  addRun(db, pid, { role: "reviewer", events: [QUIT] });
  addRun(db, pid, { started: "2026-11-26 10:00:00", finished: "2026-11-26 10:01:00" });
  const r = insertRun(db, { project_id: pid, task_id: null, agent: "lead", role: "worker", engine: "claude", model: "opus", started: "2026-11-25 10:00:00" });
  finishRun(db, r.id, { finished: "2026-11-25 10:01:00", status: "error", exit_code: 1, seconds: 1 });
  assert.equal(classifyRun(db, getRun(db, r.id)!), "start", "запуск без задачи классифицируется по статусу");
  assert.deepEqual(engineReliability(db, settings(), "2026-11-25 23:00:00"), []);
  assert.equal(row(engineReliability(db, settings(), "2026-11-26 23:00:00"), "claude", "opus")!.runs, 1);
  db.close();
});

test("isUnreliable: пара, движок целиком, модель без запусков, нет данных", () => {
  const base = { runs: 5, failures: 0, share: 0, streak: 5, kinds: {} };
  const list: EngineReliability[] = [
    { ...base, engine: "codex", model: "", unreliable: true, source: "auto" },
    { ...base, engine: "codex", model: "gpt-a", unreliable: true, source: "auto" },
    { ...base, engine: "codex", model: "gpt-b", unreliable: false, source: "auto" },
    { ...base, engine: "antigravity", model: "", unreliable: true, source: "override" },
  ];
  assert.equal(isUnreliable(list, "codex", "gpt-a"), true);
  assert.equal(isUnreliable(list, "codex", "gpt-b"), false);
  assert.equal(isUnreliable(list, "codex", null), true);
  assert.equal(isUnreliable(list, "codex", "gpt-new"), false, "сбои других моделей не переносятся на новую");
  assert.equal(isUnreliable(list, "antigravity", "gemini"), true, "ручная пометка движка целиком действует на модели без строки");
  assert.equal(isUnreliable(list, "claude", "opus"), false);
  assert.equal(isUnreliable([], "claude"), false);
});
