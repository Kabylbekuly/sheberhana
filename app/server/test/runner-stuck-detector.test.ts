import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { listRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { parseLine } from "../src/engines/claude.ts";
import { Channel } from "../src/engines/board-server.ts";
import { SUCCESS_LIMIT, WAIT_LIMIT, createStuckDetector, isWaitCall, normalizeOutput } from "../src/runner/stuck-detector.ts";
import { runWorker } from "../src/runner/worker.ts";

/** Ждёт отмены и заканчивает поток, как настоящий движок: end {null, "остановлен"}. */
async function* untilAborted(job: EngineJob): AsyncGenerator<EngineEvent> {
  if (!job.signal.aborted) await new Promise((r) => job.signal.addEventListener("abort", r, { once: true }));
  yield { type: "end", exit_code: null, error: "остановлен" };
}

// задачи прежних проверок — с галочкой «Тесты»: детектор ставит паузу только задаче с галочками строгости
async function runOne(
  t: { after: (fn: () => void) => void },
  run: (job: EngineJob) => AsyncIterable<EngineEvent>,
  flags: Record<string, boolean> = { strict_tests: true },
) {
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
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "one", scope: ["src/a.ts"], ...flags }));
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

test("запуск задачи на доверии: 3 одинаковых вызова — только запись в журнале, запуск не прерван, паузы нет", async (t) => {
  const s = await runOne(
    t,
    async function* (job) {
      for (let i = 0; i < 4; i++) yield { type: "step", tool: "Bash", text: "npm test" };
      // запуск не прерван: поток доходит до своего конца
      assert.equal(job.signal.aborted, false);
      yield { type: "end", exit_code: 0 };
    },
    {},
  );
  // пауза, если и будет, — не из-за цикла (исполнитель вышел, не закрыв задачу)
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.doesNotMatch(task.hold_reason ?? "", /зацикливание/);
  const notes = listEvents(s.db, s.pid, "SPR-1-A-ONE").map((e) => e.text);
  assert.equal(notes.filter((x) => /^зацикливание: .* задача на доверии: запуск не прерван, паузы нет$/.test(x)).length, 1);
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

// ---------- ожидание — не цикл (журнал помех № 9) ----------

const BG = "/private/tmp/claude-501/-Users-admin-qjira-wt-SPR-40/a8e6/tasks/b8bysvxuy.output";

test("isWaitCall: опрос вывода фоновой команды, логи во временной папке, sleep, BashOutput — ожидание; работа — нет", () => {
  for (const [tool, sig] of [
    ["Read", BG],
    ["Read", `${BG} offset=10`],
    ["Bash", `tail -n 50 ${BG}`],
    ["Bash", `grep -n -A30 "✖ релиз" ${BG} | sed -n '1,45p'`],
    ["Bash", "tail -20 /tmp/test-run.log"],
    ["Bash", "cat app/server/test-output.log"],
    ["Bash", "sleep 30"],
    ["Bash", "ps aux | grep vitest"],
    ["BashOutput", "b8bysvxuy"],
    ["TaskOutput", "b1"],
    ["Monitor", "tests done"],
  ] as const) {
    assert.equal(isWaitCall(tool, sig), true, `${tool}: ${sig}`);
  }
  for (const [tool, sig] of [
    ["Read", "/Users/admin/qjira-wt/SPR-1/app/server/test/roadmap.test.ts"],
    ["Bash", "sed -n '1,40p' server/src/git/exec.ts"],
    ["Bash", "npm test"],
    ["Bash", "node --test test/a.test.ts"],
    ["Bash", "cat package.json"],
    ["Grep", "pattern"],
    ["read_file", "src/a.ts"],
  ] as const) {
    assert.equal(isWaitCall(tool, sig), false, `${tool}: ${sig}`);
  }
});

test("опрос вывода фоновой команды подряд (run 899: три Read за 4 с) — не цикл; бесконечный опрос — цикл на WAIT_LIMIT", () => {
  const d = createStuckDetector();
  const poll: EngineEvent = { type: "step", tool: "Read", text: BG };
  for (let i = 1; i < WAIT_LIMIT; i++) assert.equal(d.onEvent(poll), null, `опрос ${i}`);
  const s = d.onEvent(poll);
  assert.ok(s);
  assert.equal(s.count, WAIT_LIMIT);
  assert.match(s.reason, new RegExp(`зацикливание: ${WAIT_LIMIT} раза подряд один и тот же вызов без правок файлов`));
});

test("с ответами инструментов: тот же вызов с другим ответом — не повтор; с тем же ответом три раза — цикл", () => {
  const d = createStuckDetector();
  const step: EngineEvent = { type: "step", tool: "Bash", text: "node --test test/a.test.ts" };
  const answer = (text: string, error = true) => ({ tool: "Bash", key: "node --test test/a.test.ts", error, text });
  // тесты под нагрузкой падают по-разному — агент вправе перезапустить
  for (const out of ["✖ a (12ms)\nfail 1", "✖ b (40ms)\nfail 1", "✔ все (3s)\npass 9"]) {
    assert.equal(d.onEvent(step), null);
    assert.equal(d.onToolResult(answer(out)), null);
  }
  assert.equal(d.signal, null, "третий вызов без ответа больше не судится по одному вызову");
  // тот же провал три раза подряд (длительности и время не в счёт) — цикл
  for (const ms of [10, 11]) {
    d.onEvent(step);
    assert.equal(d.onToolResult(answer(`✖ a (${ms}ms) в 2026-12-05 21:0${ms % 10}:00\nfail 1`)), null);
  }
  d.onEvent(step);
  const s = d.onToolResult(answer("✖ a (99ms) в 2026-12-05 21:05:00\nfail 1"));
  assert.ok(s);
  assert.equal(s.kind, "tool");
  assert.equal(s.count, 3);
  assert.equal(s.what, "Bash: node --test test/a.test.ts");
  assert.match(s.reason, /^зацикливание: 3 раза подряд один и тот же вызов с тем же ответом без правок файлов \(Bash: node --test/);
});

test("с ответами: команда ушла в фон или превысила время — перезапуск не в счёт (повтор долгих тестов после обрыва)", () => {
  const d = createStuckDetector();
  const step: EngineEvent = { type: "step", tool: "Bash", text: "npm test" };
  const answer = (text: string) => ({ tool: "Bash", key: "npm test", error: false, text });
  for (const text of [
    "Command was moved to the background (ID: b1) after running for 120s. Output is being written to: /private/tmp/x/tasks/b1.output",
    "Command running in background with ID: b2. Output is being written to: /private/tmp/x/tasks/b2.output",
    "Command timed out after 2m 0.0s",
    "Command was moved to the background (ID: b3) after running for 120s. Output is being written to: /private/tmp/x/tasks/b3.output",
  ]) {
    assert.equal(d.onEvent(step), null);
    assert.equal(d.onToolResult(answer(text)), null);
  }
  assert.equal(d.signal, null);
});

test("с ответами: тот же успешный ответ — цикл только с SUCCESS_LIMIT-го раза (ловля нестабильного теста — работа)", () => {
  const d = createStuckDetector();
  const step: EngineEvent = { type: "step", tool: "Bash", text: "node --test test/scenarios-review.test.ts | grep DBG" };
  const ok = { tool: "Bash", key: "node --test test/scenarios-review.test.ts | grep DBG", error: false, text: "DBG [2026-11-27 02:43] fake-1 запущен" };
  for (let i = 1; i < SUCCESS_LIMIT; i++) {
    d.onEvent(step);
    assert.equal(d.onToolResult(ok), null, `прогон ${i}`);
  }
  d.onEvent(step);
  const s = d.onToolResult(ok);
  assert.equal(s?.count, SUCCESS_LIMIT);
  assert.match(s?.reason ?? "", /с тем же ответом/);
});

test("с ответами: ответ на другой вызов не считается; правка обнуляет серию", () => {
  const d = createStuckDetector();
  const read: EngineEvent = { type: "step", tool: "Read", text: "/w/a.ts" };
  const same = { tool: "Read", key: "/w/a.ts", error: true, text: "File does not exist." };
  d.onEvent(read);
  d.onToolResult(same);
  d.onEvent(read);
  assert.equal(d.onToolResult({ ...same, key: "/w/b.ts" }), null, "ответ чужому вызову");
  d.onToolResult(same);
  d.onEvent({ type: "step", tool: "Edit", text: "/w/a.ts" });
  d.onEvent(read);
  assert.equal(d.onToolResult(same), null);
  d.onEvent(read);
  assert.equal(d.onToolResult(same), null);
  d.onEvent(read);
  assert.ok(d.onToolResult(same), "после правки — три одинаковых ответа подряд");
});

test("Channel.defer: действие выполняется после обработки прежних событий и до следующих; сбой действия не рвёт поток", async () => {
  const ch = new Channel();
  const order: string[] = [];
  ch.push({ type: "step", tool: "Bash", text: "npm test" });
  ch.defer(() => order.push("ответ"));
  ch.defer(() => {
    throw new Error("сбой получателя");
  });
  ch.push({ type: "text", text: "дальше" });
  ch.push({ type: "end", exit_code: 0 });
  ch.defer(() => order.push("после end"));
  for await (const e of ch.drain()) {
    await new Promise((r) => setTimeout(r, 5));
    order.push(e.type === "step" ? `шаг ${e.text}` : e.type);
  }
  assert.deepEqual(order, ["шаг npm test", "ответ", "text", "end"]);
});

/** Шаги Bash и ответы на них — как их передаёт адаптер claude (ответ после обработки шага). */
async function* bashRuns(job: EngineJob, outputs: string[]): AsyncGenerator<EngineEvent> {
  for (const out of outputs) {
    yield { type: "step", tool: "Bash", text: "node --test test/a.test.ts" };
    job.onToolResult?.({ tool: "Bash", key: "node --test test/a.test.ts", error: true, text: out });
  }
}

test("запуск: три перезапуска тестов с разным выводом — без паузы; с одинаковым — пауза «с тем же ответом»", async (t) => {
  const flaky = await runOne(t, async function* (job) {
    yield* bashRuns(job, ["✖ a\nfail 1", "✖ b\nfail 1", "✔ pass 9"]);
    yield { type: "end", exit_code: 0 };
  });
  assert.doesNotMatch(getTask(flaky.db, flaky.pid, "SPR-1-A-ONE")!.hold_reason ?? "", /зацикливание/);

  const stuck = await runOne(t, async function* (job) {
    yield* bashRuns(job, ["✖ a (3ms)\nfail 1", "✖ a (5ms)\nfail 1", "✖ a (8ms)\nfail 1"]);
    yield* untilAborted(job);
  });
  const task = getTask(stuck.db, stuck.pid, "SPR-1-A-ONE")!;
  assert.equal(task.status, "hold");
  assert.match(task.hold_reason ?? "", /зацикливание: 3 раза подряд один и тот же вызов с тем же ответом без правок файлов \(Bash: node --test test\/a\.test\.ts\)/);
});

test("детектор: во время hook-ожидания повторы не копятся, серии не склеиваются", () => {
  const d = createStuckDetector();
  const step = { type: "step" as const, tool: "Bash", text: "npm test" };
  assert.equal(d.onEvent(step), null);
  assert.equal(d.onEvent(step), null);
  d.setAgentState("permission");
  d.setAgentState("permission");
  for (let i = 0; i < 10; i++) assert.equal(d.onEvent(step), null);
  assert.equal(d.onResult("npm test", 1, "fail"), null);
  assert.equal(d.onResult("npm test", 1, "fail"), null);
  assert.equal(d.onResult("npm test", 1, "fail"), null);
  d.setAgentState("working");
  assert.equal(d.onEvent(step), null, "после ответа серия с нуля (1)");
  assert.equal(d.onEvent(step), null, "2");
  assert.equal(d.onEvent(step)?.kind, "tool", "3 — защита действует");
});

test("детектор: настоящий цикл без hooks ловится как прежде, finished не ожидание", () => {
  const d = createStuckDetector();
  d.setAgentState("finished");
  d.setAgentState(null);
  const step = { type: "step" as const, tool: "Bash", text: "npm test" };
  d.onEvent(step);
  d.onEvent(step);
  assert.equal(d.onEvent(step)?.count, 3);
  const f = createStuckDetector();
  f.onResult("x", 1, "e");
  f.onResult("x", 1, "e");
  f.setAgentState("question");
  f.setAgentState("working");
  assert.equal(f.onResult("x", 1, "e"), null, "провалы до вопроса не склеены с после");
});
