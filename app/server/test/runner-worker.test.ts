import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, listEvents } from "../src/db/tasks.ts";
import { getUsage, listRuns } from "../src/db/runs.ts";
import { setRunLimit } from "../src/db/settings.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import type { EngineEvent } from "@sheberhana/shared";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

const START = "2000-01-01 00:00:00";

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-worker-")));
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
    CreateProjectSchema.parse({ name: "demo", path: repo, check: "! grep -q bad shared.txt" }),
    "2026-11-25 10:00",
  );
  const bus = new EventBus();
  const seen: ServerEvent[] = [];
  bus.on((e) => seen.push(e));
  const board = createBoard({ db, bus });
  const pid = p.id;
  // живая сессия не ждёт ответа («0 — не ждать»): здесь проверяется прежний путь — пауза и новый запуск с resume
  setRunLimit(db, "live_wait_min", 0);
  // с галочкой «Тесты»: done проверяет «Итог» и check, как раньше (задача на доверии — trust-by-default.test.ts)
  const mk = (id: string) => board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`], strict_tests: true }));
  const lines: string[] = [];
  const done: string[] = [];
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
    runStart: START,
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    onDone: async (id) => {
      done.push(id);
    },
    log: (l) => lines.push(l),
    ...extra,
  });
  const texts = (id: string) => listEvents(db, pid, id).map((e) => `${e.who} · ${e.text}`);
  return { db, pid, board, seen, mk, lines, done, opts, texts };
}

test("обычная задача закрыта: строки runs и usage, расход в задаче, события в шине", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const r = await runWorker(s.opts());
  assert.equal(r.reason, "задач больше нет, выхожу");
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(task.status, "done");
  assert.equal(task.cost, 0.25);
  assert.equal(task.tokens, 1350);
  const runs = listRuns(s.db, { projectId: s.pid });
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.status, "ok");
  assert.equal(runs[0]!.exit_code, 0);
  assert.equal(runs[0]!.role, "worker");
  assert.equal(getUsage(s.db, runs[0]!.id)!.cost_usd, 0.25);
  assert.deepEqual(s.done, ["SPR-1-A-ONE"]);
  assert.ok(s.lines.includes("w1 → SPR-1-A-ONE"));
  assert.ok(s.lines.includes("SPR-1-A-ONE — исполнитель закончил"));
  assert.ok(s.lines.includes("w1: задач больше нет, выхожу"));
  assert.ok(s.texts("SPR-1-A-ONE").some((x) => x.startsWith("w1 · расход запуска: fake fake-1 · 1 тыс. токенов")));
  assert.ok(s.texts("SPR-1-A-ONE").includes("w1 · готово, проверка check прошла"));
  const types = s.seen.map((e) => e.type);
  assert.ok(types.includes("run.started"));
  assert.ok(types.includes("run.event"));
  assert.ok(types.includes("run.finished"));
  const states = s.seen.filter((e) => e.type === "runner.state");
  assert.equal(states.at(-1)!.alive, false);
  assert.equal(states.at(-1)!.reason, "задач больше нет, выхожу");
  assert.ok(states.some((e) => e.task_id === "SPR-1-A-ONE"));
});

test("QUIT — hold, не закрыта", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-QUIT");
  await runWorker(s.opts());
  const task = getTask(s.db, s.pid, "SPR-1-A-QUIT")!;
  assert.equal(task.status, "hold");
  assert.equal(task.hold_reason, "w1 завершился, не закрыв задачу");
  assert.ok(s.lines.includes("SPR-1-A-QUIT → hold (не закрыта)"));
  assert.deepEqual(s.done, []);
});

test("CRASH — обратно в new, выход с ОШИБКА ЗАПУСКА, строка runs со статусом error", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-CRASH");
  s.mk("SPR-1-A-ONE");
  const r = await runWorker(s.opts());
  assert.equal(r.reason, "ОШИБКА ЗАПУСКА: fake не стартовал (код 3). SPR-1-A-CRASH возвращена в new. Останавливаюсь.");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-CRASH")!.status, "new");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "new");
  assert.ok(s.texts("SPR-1-A-CRASH").includes("sheber · возвращена в new: движок fake не запустился (код 3): движок упал"));
  const runs = listRuns(s.db, { projectId: s.pid });
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.status, "error");
  assert.equal(runs[0]!.exit_code, 3);
  assert.equal(getUsage(s.db, runs[0]!.id), undefined);
});

test("нет движка — задача в new и выход", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const r = await runWorker(s.opts({ engine: "nope" }));
  assert.equal(r.reason, "ОШИБКА ЗАПУСКА: нет движка nope. SPR-1-A-ONE возвращена в new. Останавливаюсь.");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "new");
  assert.ok(s.texts("SPR-1-A-ONE").includes("sheber · возвращена в new: нет движка nope"));
});

test("NOREPORT — не закрыта", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-NOREPORT");
  await runWorker(s.opts());
  const task = getTask(s.db, s.pid, "SPR-1-A-NOREPORT")!;
  assert.notEqual(task.status, "done");
  assert.equal(task.status, "hold");
});

test("BAD — hold с записью «закрытие отклонено», body из файла забран", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-BAD");
  await runWorker(s.opts());
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-BAD")!.status, "hold");
  assert.ok(s.texts("SPR-1-A-BAD").includes("sheber · закрытие отклонено: проверка из поля check не прошла"));
  assert.match(getTaskDetail(s.db, s.pid, "SPR-1-A-BAD")!.body, /## Итог\nсделано/);
});

test("потолок usd 0.3 при трёх задачах — закрыты две", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  s.mk("SPR-1-A-TWO");
  s.mk("SPR-1-A-THREE");
  const r = await runWorker(s.opts({ budget: { usd: 0.3 } }));
  assert.ok(r.reason.startsWith("потолок расхода: "), r.reason);
  assert.ok(r.reason.includes(`потрачено $0.50 из $0.30 с ${START}`), r.reason);
  assert.ok(r.reason.endsWith(". Новых задач не беру"));
  const closed = ["SPR-1-A-ONE", "SPR-1-A-TWO", "SPR-1-A-THREE"].filter((id) => getTask(s.db, s.pid, id)!.status === "done");
  assert.equal(closed.length, 2);
});

test("отмена во время SLOW возвращает задачу в new", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-SLOW");
  const ac = new AbortController();
  const started = new Promise<void>((resolve) => {
    const tick = setInterval(() => {
      if (s.seen.some((e) => e.type === "run.started")) {
        clearInterval(tick);
        resolve();
      }
    }, 5);
  });
  const p = runWorker(s.opts({ signal: ac.signal }));
  await started;
  ac.abort();
  const r = await p;
  assert.equal(r.reason, "остановлен");
  const task = getTask(s.db, s.pid, "SPR-1-A-SLOW")!;
  assert.equal(task.status, "new");
  assert.ok(s.texts("SPR-1-A-SLOW").includes("sheber · возвращена в new: исполнитель w1 остановлен"));
  const runs = listRuns(s.db, { projectId: s.pid });
  assert.equal(runs[0]!.status, "stopped");
  assert.equal(runs[0]!.exit_code, null);
});

test("с проверкой: автор уходит на review, второй исполнитель одобряет", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const r1 = await runWorker(s.opts({ review: true }));
  assert.equal(r1.reason, "на проверке ждут задачи, проверить некому: нужен ещё исполнитель. Выхожу");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "review");
  assert.deepEqual(s.done, []);
  const r2 = await runWorker(s.opts({ review: true, name: "w2" }));
  assert.equal(r2.reason, "задач больше нет, выхожу");
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(task.status, "done");
  assert.equal(task.reviewer, "w2");
  assert.equal(task.cost, 0.5);
  assert.ok(s.lines.includes("w2 → проверка SPR-1-A-ONE (автор w1)"));
  assert.ok(s.lines.includes("SPR-1-A-ONE — одобрена"));
  assert.ok(s.texts("SPR-1-A-ONE").some((x) => x.startsWith("w2 · расход проверки: ")));
  assert.deepEqual(s.done, ["SPR-1-A-ONE"]);
  const roles = listRuns(s.db, { projectId: s.pid }).map((x) => x.role);
  assert.deepEqual(roles, ["worker", "reviewer"]);
});

test("ждёт, пока сосед работает, и выходит, когда задачи кончились", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  s.board.take(s.pid, "SPR-1-A-ONE", "other");
  s.mk("SPR-1-B-TWO");
  // TWO ждёт ONE, которую держит другой исполнитель: work не пуст — ждём
  s.board.update(s.pid, "SPR-1-B-TWO", { depends_on: ["SPR-1-A-ONE"] });
  const idle: boolean[] = [];
  const p = runWorker(s.opts({ setIdle: (v) => idle.push(v) }));
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(idle.includes(true));
  s.board.hold(s.pid, "SPR-1-A-ONE", "стоп");
  s.board.hold(s.pid, "SPR-1-B-TWO", "стоп");
  const r = await p;
  assert.equal(r.reason, "задач больше нет, выхожу");
});

test("worker.ts — тонкий координатор: модули цикла короче потолков, прежние экспорты на месте", async () => {
  const dir = path.join(import.meta.dirname, "..", "src", "runner");
  const lines = (f: string) => fs.readFileSync(path.join(dir, f), "utf8").split("\n").length;
  assert.ok(lines("worker.ts") < 350, `worker.ts: ${lines("worker.ts")} строк`);
  for (const f of ["worker-claim.ts", "worker-context.ts", "worker-execute.ts", "worker-post.ts"]) {
    assert.ok(lines(f) < 400, `${f}: ${lines(f)} строк`);
  }
  const w = await import("../src/runner/worker.ts");
  for (const name of [
    "runWorker", "ONLY_DONE_REASON", "isAssembleTask", "runLogPath", "logLine", "roundCost", "checkRunnable",
    "hitMaxTurns", "maxTurnsReason", "taskEngine", "pickedChoice", "AGENT_ENGINE_WINS", "AGENT_MODEL_WINS",
    "agentEngine", "agentBudgetOver", "agentTakes", "agentCommands", "agentInstruction", "workerPrompt", "reviewPrompt",
  ]) {
    assert.ok(name in w, `нет экспорта ${name}`);
  }
});

// ---------- продолжение сессии после ответа владельца ----------

type Seen = { resume: string | undefined; prompt: string; resumePrompt: string | undefined };

/** Движок с сессией: первый запуск сообщает session_id и ставит паузу; повторные только записывают задание. */
function sessionAdapter(seen: Seen[], opts: { failResume?: boolean } = {}): EngineAdapter {
  return {
    name: "fake",
    resume: true,
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      seen.push({ resume: job.resumeSessionId, prompt: job.prompt, resumePrompt: job.resumePrompt });
      if (job.resumeSessionId !== undefined && opts.failResume) {
        yield { type: "end", exit_code: 1, error: `No conversation found with session ID ${job.resumeSessionId}` };
        return;
      }
      job.onSession?.(`sess-${seen.length}`);
      yield { type: "text", text: "работаю" };
      if (seen.length === 1) await job.session.hold("какой формат?");
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.1, model: "m" };
      yield { type: "end", exit_code: 0 };
    },
  };
}

test("session_id сохраняется в runs.engine_session_id и виден в списке запусков", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const seen: Seen[] = [];
  await runWorker(s.opts({ engines: { fake: sessionAdapter(seen) } }));
  const runs = listRuns(s.db, { projectId: s.pid, taskId: "SPR-1-A-ONE" });
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.engine_session_id, "sess-1");
});

test("повторный запуск после hold и ответа владельца на том же движке идёт с resumeSessionId и коротким ответом", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const seen: Seen[] = [];
  const engines = { fake: sessionAdapter(seen) };
  await runWorker(s.opts({ engines }));
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "hold");
  assert.equal(seen[0]!.resume, undefined);
  s.board.answer(s.pid, "SPR-1-A-ONE", { text: "JSON" });
  await runWorker(s.opts({ engines }));
  assert.equal(seen.length, 2);
  assert.equal(seen[1]!.resume, "sess-1");
  assert.match(seen[1]!.resumePrompt ?? "", /JSON/);
});

test("простое снятие паузы без ответа — полный запуск без resume", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const seen: Seen[] = [];
  const engines = { fake: sessionAdapter(seen) };
  await runWorker(s.opts({ engines }));
  s.board.resume(s.pid, "SPR-1-A-ONE");
  await runWorker(s.opts({ engines }));
  assert.equal(seen.length, 2);
  assert.equal(seen[1]!.resume, undefined);
});

test("resume отказал по сессии — прозрачный повтор полным запуском в том же запуске", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const seen: Seen[] = [];
  const engines = { fake: sessionAdapter(seen, { failResume: true }) };
  await runWorker(s.opts({ engines }));
  s.board.answer(s.pid, "SPR-1-A-ONE", { text: "JSON" });
  await runWorker(s.opts({ engines }));
  assert.equal(seen.length, 3);
  assert.equal(seen[1]!.resume, "sess-1");
  assert.equal(seen[2]!.resume, undefined);
  const runs = listRuns(s.db, { projectId: s.pid, taskId: "SPR-1-A-ONE" });
  assert.equal(runs.length, 2);
  assert.equal(runs[1]!.status, "ok");
  assert.equal(runs[1]!.exit_code, 0);
});
