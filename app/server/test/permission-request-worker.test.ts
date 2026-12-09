import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent } from "../src/db/agents.ts";
import { getTask, listEvents, updateTask } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter, EngineDenial, EngineJob } from "../src/engines/types.ts";
import { runWorker } from "../src/runner/worker.ts";
import { DENIED_NOTE_CHARS, DENIED_NOTE_MAX, deniedNote, permissionPrefixes } from "../src/runner/worker-post.ts";
import type { Agent } from "@sheberhana/shared";

// Запуск исполнителя кончился с отказами движка: без закрытия — пауза-вопрос «Разрешить в проекте?», с закрытием — заметка.

const ID = "SPR-1-A-PERMRUN";

const USAGE: EngineEvent = { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "q" };

/** Движок, который сообщает отказы и (если close) сам переводит задачу дальше, как после sheber done. */
function denying(denials: EngineDenial[], close?: (job: EngineJob) => void): EngineAdapter {
  return {
    name: "deny",
    async *run(job): AsyncGenerator<EngineEvent> {
      yield { type: "text", text: "пробую собрать" };
      if (denials.length > 0) job.onDenials?.(denials);
      close?.(job);
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

async function run(
  t: { after: (fn: () => void) => void },
  engine: (pid: number, db: ReturnType<typeof openDb>) => EngineAdapter,
  commands: string[] = [],
  agentCommands?: string[],
  signal: AbortSignal = new AbortController().signal,
  flags: { strict_tests?: boolean; strict_security?: boolean } = {},
) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-permrun-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", commands }), "2026-12-04 10:00").id;
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  board.create(pid, CreateTaskSchema.parse({ id: ID, title: "Собрать apk", scope: ["src/"], ...flags }));
  const agent = agentCommands ? insertAgent(db, { name: "w1", role: "worker", engine: "deny", allowed_commands: agentCommands }) : undefined;
  await runWorker({
    agent,
    db,
    board,
    bus,
    projectId: pid,
    name: "w1",
    engine: "deny",
    engines: { deny: engine(pid, db) },
    review: false,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal,
    peers: () => [],
    setIdle: () => {},
    log: () => {},
    logsDir: path.join(root, "logs"),
  });
  const q = db.prepare("SELECT question, options, details FROM task_questions WHERE project_id = ? AND task_id = ?").get(pid, ID) as
    | { question: string; options: string; details: string }
    | undefined;
  return { task: getTask(db, pid, ID)!, texts: listEvents(db, pid, ID).map((e) => e.text), q };
}

test("не закрыл и есть отказ Bash вне списка — пауза-вопрос с двумя вариантами, без «не закрыв задачу» и повтора", async (t) => {
  const r = await run(t, () => denying([{ tool: "Bash", command: "cd app && flutter build apk" }, { tool: "Bash", command: "npm test" }, { tool: "Bash", command: "sh gradlew" }]), ["npm test"]);
  assert.equal(r.task.status, "hold");
  assert.ok(r.q, "вопрос записан");
  assert.equal(r.q.question, "Исполнителю нужна команда `flutter build`. Разрешить в проекте правило `Bash(flutter build:*)`? Ещё отказано: `sh gradlew`.");
  assert.deepEqual(JSON.parse(r.q.options), ["Разрешить `flutter build` в проекте", "Не разрешать"]);
  assert.deepEqual(JSON.parse(r.q.details), { kind: "permission", command: "flutter build", allow: 1, deny: 2 });
  assert.ok(!r.texts.some((x) => x.includes("не закрыв задачу") || x.startsWith("повтор невозможен")));
});

test("не закрыл, но отказы только в уже разрешённом или не Bash — как раньше: пауза «не закрыв задачу»", async (t) => {
  const r = await run(t, () => denying([{ tool: "WebFetch" }, { tool: "Bash", command: "npm test -- --watch" }, { tool: "Bash", command: "git push" }]), ["npm test"]);
  assert.equal(r.task.status, "hold");
  assert.equal(r.q, undefined);
  assert.equal(r.task.hold_reason, "w1 завершился, не закрыв задачу");
});

test("runWorker с агентом: команды агента (allowed_commands) не спрашиваются, вопрос — о первой вне их", async (t) => {
  const denied: EngineDenial[] = [{ tool: "Bash", command: "flutter build apk" }, { tool: "Bash", command: "make all" }];
  const r = await run(t, () => denying(denied), [], ["flutter build"]);
  assert.equal(r.task.status, "hold");
  assert.equal(r.q?.question, "Исполнителю нужна команда `make all`. Разрешить в проекте правило `Bash(make all)`?");
});

test("runWorker с агентом: всё отказанное уже в командах агента — вопроса нет, пауза «не закрыв задачу»", async (t) => {
  const denied: EngineDenial[] = [{ tool: "Bash", command: "flutter build apk" }];
  const r = await run(t, () => denying(denied), [], ["flutter build"]);
  assert.equal(r.q, undefined);
  assert.equal(r.task.hold_reason, "w1 завершился, не закрыв задачу");
});

test("не закрыл и отказов нет — как раньше", async (t) => {
  const r = await run(t, () => denying([]));
  assert.equal(r.task.hold_reason, "w1 завершился, не закрыв задачу");
  assert.equal(r.q, undefined);
});

test("закрыл задачу несмотря на отказы — заметка со списком отказов, без паузы и вопроса", async (t) => {
  const r = await run(t, (pid, db) =>
    denying([{ tool: "Bash", command: "flutter build apk" }, { tool: "WebFetch" }], () => {
      // как после sheber done без проверяющего: задача ушла из work
      updateTask(db, pid, ID, { status: "done" });
    }),
  );
  assert.equal(r.task.status, "done");
  assert.equal(r.q, undefined);
  assert.ok(r.texts.includes("движок отказал исполнителю в 2 действиях: `flutter build apk`; WebFetch"));
  assert.ok(!r.texts.some((x) => x.startsWith("HOLD:")));
});

test("отказы вместе с error_max_turns — вопрос о разрешении, пояснение про потолок ходов — заметкой", async (t) => {
  const engine: EngineAdapter = {
    name: "deny",
    async *run(job): AsyncGenerator<EngineEvent> {
      job.onDenials?.([{ tool: "Bash", command: "flutter build apk" }]);
      yield { ...USAGE, status: "error_max_turns" } as EngineEvent;
      yield { type: "end", exit_code: 0 };
    },
  };
  const r = await run(t, () => engine);
  assert.equal(r.task.status, "hold");
  assert.equal(JSON.parse(r.q!.details).command, "flutter build");
  assert.ok(r.texts.some((x) => /^упёрся в потолок ходов \(\d+\), работа в рабочей копии сохранена/.test(x)), r.texts.join("\n"));
  assert.ok(!r.texts.some((x) => x.includes("не закрыв задачу")));
});

test("без отказов error_max_turns — пауза «не закрыв задачу» с пояснением, как раньше", async (t) => {
  const engine: EngineAdapter = {
    name: "deny",
    async *run(): AsyncGenerator<EngineEvent> {
      yield { ...USAGE, status: "error_max_turns" } as EngineEvent;
      yield { type: "end", exit_code: 0 };
    },
  };
  const r = await run(t, () => engine);
  assert.equal(r.q, undefined);
  assert.match(r.task.hold_reason ?? "", /^w1 завершился, не закрыв задачу: упёрся в потолок ходов/);
});

test("запуск прерван StuckDetector — отказы не теряются: пауза с причиной цикла и заметка со списком отказов", async (t) => {
  const engine: EngineAdapter = {
    name: "deny",
    async *run(job): AsyncGenerator<EngineEvent> {
      job.onDenials?.([{ tool: "Bash", command: "flutter build apk" }]);
      for (let i = 0; i < 3; i++) yield { type: "step", tool: "Bash", text: "flutter build apk" };
      if (!job.signal.aborted) await new Promise((res) => job.signal.addEventListener("abort", res, { once: true }));
      yield { type: "end", exit_code: null, error: "остановлен" };
    },
  };
  // пауза по зацикливанию — только у задачи с галочкой строгости; на доверии детектор лишь пишет событие
  const r = await run(t, () => engine, [], undefined, undefined, { strict_tests: true });
  assert.equal(r.task.status, "hold");
  assert.match(r.task.hold_reason ?? "", /^зацикливание: 3 раза подряд/);
  assert.ok(r.texts.includes("движок отказал исполнителю в 1 действиях: `flutter build apk`"), r.texts.join("\n"));
});

test("заметка об отказах: не больше 8, команда в одну строку до 120 символов, пустое имя инструмента — «инструмент»", () => {
  const long = `flutter build apk ${"x".repeat(200)}`;
  const denied: EngineDenial[] = [
    { tool: "Bash", command: "flutter\n  build   apk" },
    { tool: "Bash", command: long },
    { tool: "" },
    ...Array.from({ length: 7 }, (_, i) => ({ tool: `T${i}` })),
  ];
  const note = deniedNote(denied);
  assert.ok(note.startsWith("движок отказал исполнителю в 10 действиях: `flutter build apk`; "), note);
  assert.ok(note.includes(`\`${long.slice(0, DENIED_NOTE_CHARS)}\`;`), "команда обрезана до 120");
  assert.ok(!note.includes(long.slice(0, DENIED_NOTE_CHARS + 1)));
  assert.ok(note.includes("; инструмент; T0"), "пустое имя заменено");
  assert.ok(note.includes("T4") && !note.includes("T5"), `в списке ровно ${DENIED_NOTE_MAX}`);
  assert.ok(note.endsWith(" и ещё 2"), note);
  assert.equal(deniedNote([{ tool: "WebFetch" }]), "движок отказал исполнителю в 1 действиях: WebFetch");
});

test("кандидаты учитывают команды агента (allowed_commands), а не только проекта", () => {
  const denied: EngineDenial[] = [{ tool: "Bash", command: "flutter build apk" }, { tool: "Bash", command: "make all" }];
  assert.deepEqual(permissionPrefixes(denied, []), ["flutter build", "make all"]);
  const agent = { allowed_commands: ["flutter build"] } as unknown as Agent;
  // `make` без таблицы — только целиком: запись `make` не покрывает `make all`, покрывает точная запись
  assert.deepEqual(permissionPrefixes(denied, ["make all"], agent), []);
  assert.deepEqual(permissionPrefixes(denied, [], agent), ["make all"]);
});
