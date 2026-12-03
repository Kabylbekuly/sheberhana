import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask } from "../src/db/tasks.ts";
import { listRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { parseLine } from "../src/engines/claude.ts";
import { createStuckDetector, normalizeOutput } from "../src/runner/stuck-detector.ts";
import { runWorker } from "../src/runner/worker.ts";

/** Ждёт отмены и заканчивает поток, как настоящий движок: end {null, "остановлен"}. */
async function* untilAborted(job: EngineJob): AsyncGenerator<EngineEvent> {
  if (!job.signal.aborted) await new Promise((r) => job.signal.addEventListener("abort", r, { once: true }));
  yield { type: "end", exit_code: null, error: "остановлен" };
}

async function runOne(t: { after: (fn: () => void) => void }, run: (job: EngineJob) => AsyncIterable<EngineEvent>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-stuck-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "a.ts"), "export function a() {}\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "false" }), "2026-11-25 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "one", scope: ["src/a.ts"] }));
  const jobs: EngineJob[] = [];
  const adapter: EngineAdapter = {
    name: "fake",
    run(job) {
      jobs.push(job);
      return run(job);
    },
  };
  const lines: string[] = [];
  const outer = new AbortController();
  const r = await runWorker({
    db, board, bus, projectId: p.id, name: "w1", engine: "fake", engines: { fake: adapter },
    review: false, budget: {}, runStart: "2000-01-01 00:00:00", pollMs: 20, signal: outer.signal,
    peers: () => [], setIdle: () => {}, log: (l) => lines.push(l),
  });
  return { db, pid: p.id, jobs, lines, r, outer };
}

test("запуск: 3 одинаковых вызова инструмента подряд — запуск прерван, задача на паузе с причиной цикла", async (t) => {
  const s = await runOne(t, async function* (job) {
    for (let i = 0; i < 3; i++) yield { type: "step", tool: "Bash", text: "npm test" };
    yield* untilAborted(job);
  });
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(task.status, "hold");
  assert.match(task.hold_reason ?? "", /^зацикливание: 3 раза подряд один и тот же вызов без правок файлов \(Bash: npm test\)/);
  assert.equal(s.outer.signal.aborted, false, "прерван только запуск, не исполнитель");
  assert.equal(s.r.reason, "задач больше нет, выхожу");
  const runs = listRuns(s.db, { projectId: s.pid });
  assert.equal(runs.length, 1);
  assert.notEqual(runs[0]!.status, "stopped");
  // карта scope — в задании исполнителя
  assert.match(s.jobs[0]!.prompt, /Карта scope[^\n]*\n- src\/a\.ts — экспорты: function a/);
});

test("запуск: 3 одинаковых провала sheber done подряд — прерывание и пауза", async (t) => {
  const answers: string[] = [];
  const s = await runOne(t, async function* (job) {
    for (let i = 0; i < 3 && !job.signal.aborted; i++) {
      yield { type: "step", tool: "Bash", text: `sheber done попытка ${i}` };
      const r = await job.session.done();
      answers.push(r.message);
    }
    yield* untilAborted(job);
  });
  assert.equal(answers.length, 3);
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(task.status, "hold");
  assert.match(task.hold_reason ?? "", /^зацикливание: 3 раза подряд одинаковый провал «sheber done» \(код 1\)/);
});

test("запуск без повторов: детектор не мешает обычному выходу", async (t) => {
  const s = await runOne(t, async function* () {
    yield { type: "step", tool: "Bash", text: "npm test" };
    yield { type: "step", tool: "Edit", text: "src/a.ts" };
    yield { type: "step", tool: "Bash", text: "npm test" };
    yield { type: "end", exit_code: 0 };
  });
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.doesNotMatch(task.hold_reason ?? "", /зацикливание/);
});

const FAIL = "✖ сервер: падает (12.5ms)\nℹ fail 1\nℹ duration_ms 812.3";

test("3 одинаковых провала команды подряд — сигнал прерывания с описанием цикла", () => {
  const d = createStuckDetector();
  assert.equal(d.onResult("npm test", 1, FAIL), null);
  // длительность другая — это тот же провал
  assert.equal(d.onResult("npm test", 1, FAIL.replace("12.5ms", "14ms").replace("812.3", "905")), null);
  const s = d.onResult("npm test", 1, FAIL);
  assert.ok(s);
  assert.equal(s.kind, "failure");
  assert.equal(s.count, 3);
  assert.equal(s.what, "npm test");
  assert.match(s.reason, /^зацикливание: 3 раза подряд одинаковый провал «npm test» \(код 1\)/);
  assert.match(s.reason, /сервер: падает/);
  assert.equal(d.signal, s);
  // дальше — тот же первый сигнал
  assert.equal(d.onResult("npm test", 0, ""), s);
});

test("успех, другой провал или правка файла сбрасывают счёт провалов", () => {
  const d = createStuckDetector();
  d.onResult("npm test", 1, FAIL);
  d.onResult("npm test", 1, FAIL);
  assert.equal(d.onResult("npm test", 0, "ok"), null);
  d.onResult("npm test", 1, FAIL);
  d.onResult("npm test", 1, FAIL);
  assert.equal(d.onResult("npm test", 1, "другая ошибка"), null);
  d.onResult("npm test", 1, FAIL);
  d.onResult("npm test", 1, FAIL);
  assert.equal(d.onEvent({ type: "step", tool: "Edit", text: "src/a.ts" }), null);
  assert.equal(d.onResult("npm test", 1, FAIL), null);
  assert.equal(d.signal, null);
});

test("3 одинаковых вызова инструмента подряд без правок — сигнал; правка или другой вызов сбрасывают", () => {
  const d = createStuckDetector();
  const step = { type: "step", tool: "Bash", text: "npm test" } as const;
  assert.equal(d.onEvent(step), null);
  assert.equal(d.onEvent({ type: "text", text: "посмотрю ещё раз" }), null, "текст модели не прерывает повтор");
  assert.equal(d.onEvent(step), null);
  assert.equal(d.onEvent({ type: "step", tool: "Write", text: "src/a.ts" }), null);
  assert.equal(d.onEvent(step), null);
  assert.equal(d.onEvent({ type: "step", tool: "Read", text: "src/a.ts" }), null);
  assert.equal(d.onEvent(step), null);
  assert.equal(d.onEvent(step), null);
  const s = d.onEvent(step);
  assert.ok(s);
  assert.equal(s.kind, "tool");
  assert.equal(s.count, 3);
  assert.equal(s.what, "Bash: npm test");
  assert.match(s.reason, /3 раза подряд один и тот же вызов без правок файлов \(Bash: npm test\)/);
});

test("порог настраивается, но не меньше 2; usage и end не считаются", () => {
  const d = createStuckDetector({ limit: 1 });
  assert.equal(d.onResult("sheber done", 1, "проверка не прошла"), null);
  assert.ok(d.onResult("sheber done", 1, "проверка не прошла"));
  const e = createStuckDetector();
  for (let i = 0; i < 5; i++) assert.equal(e.onEvent({ type: "end", exit_code: 1, error: "x" }), null);
});

test("normalizeOutput: убирает цвета, время и длительности", () => {
  assert.equal(normalizeOutput("\x1b[31m✖\x1b[39m t (12ms)  в 2026-11-30 02:12:01"), "✖ t (<длит>) в <время>");
});

test("три Read одного файла с разными offset подряд — сигнала нет; три одинаковых (тот же offset/limit) — сигнал есть", () => {
  const d = createStuckDetector();
  const readLine = (input: Record<string, unknown>) =>
    parseLine(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input }] } })).events[0]!;

  // чтение длинного файла по частям (как в run 1270): разные offset — не цикл
  assert.equal(d.onEvent(readLine({ file_path: "/repo/attention.test.tsx", offset: 1, limit: 100 })), null);
  assert.equal(d.onEvent(readLine({ file_path: "/repo/attention.test.tsx", offset: 101, limit: 100 })), null);
  assert.equal(d.onEvent(readLine({ file_path: "/repo/attention.test.tsx", offset: 201, limit: 100 })), null);
  assert.equal(d.signal, null);

  // три одинаковых Read с теми же offset и limit подряд — зацикливание ловится
  const same = readLine({ file_path: "/repo/attention.test.tsx", offset: 101, limit: 100 });
  assert.equal(d.onEvent(same), null);
  assert.equal(d.onEvent(same), null);
  const sig = d.onEvent(same);
  assert.ok(sig);
  assert.equal(sig.kind, "tool");
  assert.equal(sig.count, 3);
  assert.match(sig.what, /^Read: \/repo\/attention\.test\.tsx/);
  assert.match(sig.reason, /зацикливание: 3 раза подряд один и тот же вызов без правок файлов/);
});

test("запуск: чтение длинного файла по частям через runWorker не ставит задачу на паузу", async (t) => {
  const s = await runOne(t, async function* () {
    for (const offset of [1, 101, 201, 301]) {
      const ev = parseLine(
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "src/a.ts", offset, limit: 100 } }] },
        }),
      ).events[0]!;
      yield ev;
    }
    yield { type: "end", exit_code: 0 };
  });
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.doesNotMatch(task.hold_reason ?? "", /зацикливание/);
});

test("шаг без key (другие движки) сравнивается по text, как раньше", () => {
  const d = createStuckDetector();
  // разный text без key — не цикл
  assert.equal(d.onEvent({ type: "step", tool: "shell", text: "sed -n '1,100p' src/a.ts" }), null);
  assert.equal(d.onEvent({ type: "step", tool: "shell", text: "sed -n '101,200p' src/a.ts" }), null);
  assert.equal(d.onEvent({ type: "step", tool: "shell", text: "sed -n '201,300p' src/a.ts" }), null);
  assert.equal(d.signal, null);

  // одинаковый text без key 3 раза подряд — сигнал
  const plain: EngineEvent = { type: "step", tool: "read_file", text: "src/a.ts" };
  assert.equal(d.onEvent(plain), null);
  assert.equal(d.onEvent(plain), null);
  const sig = d.onEvent(plain);
  assert.ok(sig);
  assert.equal(sig.kind, "tool");
  assert.equal(sig.count, 3);
  assert.equal(sig.what, "read_file: src/a.ts");
});
