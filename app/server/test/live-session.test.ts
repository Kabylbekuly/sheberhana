import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { LiveInputResultSchema, LiveSessionSchema, RunSchema, UsageSchema } from "@sheberhana/shared";
import { z } from "zod";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { worktreeBase } from "../src/git/worktree.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { CONTINUE_PROMPT, LiveSession, liveSessionEnv, STOP_PROMPT } from "../src/runner/live-session.ts";
import { createRunWatchdog, watchdogEnv } from "../src/runner/run-watchdog.ts";
import type { WatchdogSignal } from "../src/runner/run-watchdog.ts";
import { makeScenario, until } from "./helpers/scenario.ts";
import type { Scenario } from "./helpers/scenario.ts";

// Живая сессия агента (окно «Терминал», runner/live-session.ts) на подделке движка: вопрос не завершает «процесс»,
// ответ доходит в ту же сессию, задача закрывается без повторного запуска; ожидание ограничено live_wait_min;
// у движка без живого ввода — продолжение той же сессии по id; сообщение владельца посреди работы.

const RunsSchema = z.array(z.object({ run: RunSchema, usage: UsageSchema.nullable() }));

const open: Scenario[] = [];
after(async () => {
  for (const s of open) await s.close();
  liveSessionEnv.minuteMs = 60_000;
});

async function scenario(): Promise<Scenario> {
  const s = await makeScenario({
    engines: {
      // как claude: живой ввод в процесс
      fakelive: createFakeAdapter({ delayMs: 50, liveInput: true }),
      // как codex/qwen: без живого ввода, продолжение сессии по id
      fakeresume: createFakeAdapter({ delayMs: 50, resume: true }),
    },
  });
  open.push(s);
  return s;
}

async function live(s: Scenario, id: string) {
  const r = await s.api("GET", `tasks/${id}/live`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return LiveSessionSchema.parse(r.body);
}

async function runs(s: Scenario, id: string) {
  const r = await s.api("GET", `runs?task=${id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return RunsSchema.parse(r.body);
}

async function runLog(s: Scenario, runId: number): Promise<string[]> {
  const r = await s.api("GET", `runs/${runId}/log`);
  assert.equal(r.status, 200);
  return String(r.body).split("\n");
}

const answerFile = (s: Scenario, id: string) => fs.readFileSync(path.join(worktreeBase(s.repo), id, "answer.txt"), "utf8");

test("вопрос агента: процесс жив и ждёт, ответ из «Ждёт меня» доходит в ту же сессию, задача закрыта без повторного запуска", async () => {
  const s = await scenario();
  const id = "SPR-1-A-ASK";
  await s.mk(id, "a/**");
  assert.equal((await s.api("POST", "runners", { count: 1, engine: "fakelive" })).status, 201);
  await until(async () => (await live(s, id)).state === "waiting", "сессия ждёт ответа");
  const waiting = await live(s, id);
  assert.equal(waiting.mode, "stdin");
  assert.ok(waiting.wait_until, "видно, до какого времени ждёт");
  const held = await s.task(id);
  assert.equal(held.status, "hold", "вопрос виден в «Ждёт меня»: задача на паузе");
  assert.ok((await s.runners()).some((r) => r.alive && r.task_id === id), "исполнитель не ушёл с задачи");

  // ответ вариантом, как кнопка в «Ждёт меня» и MCP answer_task (тот же POST …/answer)
  const ans = await s.api("POST", `tasks/${id}/answer`, { option: 1 });
  assert.equal(ans.status, 200, JSON.stringify(ans.body));
  assert.equal(ans.body.status, "work", "задача сразу снова в работе у того же исполнителя, а не в new");
  await s.waitIdle();

  const done = await s.task(id);
  assert.ok(done.status === "review" || done.status === "done", `задача закрыта: ${done.status}`);
  assert.match(answerFile(s, id), /«синий»/, "ответ дошёл агенту в ту же сессию");
  assert.equal((await runs(s, id)).length, 1, "без повторного запуска");
  assert.ok(done.events.some((e) => e.text.includes("ответ передан в живую сессию")));
  assert.equal((await live(s, id)).live, false, "запуск кончился — сессии нет");
});

async function askItem(s: Scenario, id: string) {
  const r = await s.api("GET", "/api/dashboard/attention");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const items = (r.body as { items?: Array<{ kind: string; task_id?: string; question?: string | null; options?: string[] }> }).items ?? (r.body as never);
  return (items as Array<{ kind: string; task_id?: string; question?: string | null; options?: string[] }>).find((i) => i.kind === "question" && i.task_id === id);
}

test("«Ждёт меня» во время живого ожидания: вопрос с вариантами виден, ответ вариантом доходит в ту же сессию (stdin)", async () => {
  const s = await scenario();
  const id = "SPR-1-H-ASK";
  await s.mk(id, "h/**");
  await s.api("POST", "runners", { count: 1, engine: "fakelive" });
  await until(async () => (await live(s, id)).state === "waiting", "сессия ждёт ответа");
  const item = await askItem(s, id);
  assert.ok(item, "вопрос задачи есть в выдаче «Ждёт меня»");
  assert.equal(item.question, "Какой цвет?");
  assert.deepEqual(item.options, ["синий", "красный"]);
  const ans = await s.api("POST", `tasks/${id}/answer`, { option: 2 });
  assert.equal(ans.status, 200, JSON.stringify(ans.body));
  assert.equal(ans.body.status, "work");
  await s.waitIdle();
  assert.match(answerFile(s, id), /«красный»/, "ответ дошёл в ту же сессию");
  assert.equal((await runs(s, id)).length, 1, "запуск один");
  assert.equal(await askItem(s, id), undefined, "после ответа вопроса в выдаче нет");
});

test("«Ждёт меня» у движка с resume: вопрос виден во время ожидания, ответ продолжает ту же сессию по id в том же запуске", async () => {
  const s = await scenario();
  const id = "SPR-1-I-ASK";
  await s.mk(id, "i/**");
  await s.api("POST", "runners", { count: 1, engine: "fakeresume" });
  await until(async () => (await live(s, id)).state === "waiting", "сессия ждёт ответа");
  assert.equal((await live(s, id)).mode, "resume");
  const item = await askItem(s, id);
  assert.ok(item, "вопрос задачи есть в выдаче «Ждёт меня»");
  assert.equal(item.question, "Какой цвет?");
  assert.deepEqual(item.options, ["синий", "красный"]);
  const ans = await s.api("POST", `tasks/${id}/answer`, { option: 1 });
  assert.equal(ans.status, 200, JSON.stringify(ans.body));
  await s.waitIdle();
  assert.match(answerFile(s, id), /«синий»/);
  const list = await runs(s, id);
  assert.equal(list.length, 1, "одна запись запуска");
  assert.equal(list[0]!.run.engine_session_id, `fake-session-${id}`);
  const log = await runLog(s, list[0]!.run.id);
  assert.ok(log.some((l) => l.includes(`продолжаю сессию fake-session-${id}`)), "продолжена та же сессия по id");
});

test("таймаут ожидания: по истечении live_wait_min — пауза, как раньше; ответ потом идёт обычным путём", async () => {
  const s = await scenario();
  liveSessionEnv.minuteMs = 60;
  const put = await s.api("PUT", "/api/engines/run-limits", { live_wait_min: 2 });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.live_wait_min, 2);
  const id = "SPR-1-B-ASK";
  await s.mk(id, "b/**");
  await s.api("POST", "runners", { count: 1, engine: "fakelive" });
  await s.waitIdle();
  liveSessionEnv.minuteMs = 60_000;
  const t = await s.task(id);
  assert.equal(t.status, "hold", "ответа не было — задача на паузе с вопросом");
  assert.ok(t.events.some((e) => e.text.includes("живая сессия ждала ответа 2 мин")), "в журнале — почему сессия закрыта");
  assert.equal((await live(s, id)).live, false);
  const log = await runLog(s, (await runs(s, id))[0]!.run.id);
  assert.ok(log.some((l) => l.includes("ожидание владельца истекло")), "в ленте запуска видно истечение");
  // ответ без живой сессии — обычный путь: задача в new
  const ans = await s.api("POST", `tasks/${id}/answer`, { text: "красный" });
  assert.equal(ans.body.status, "new");
});

test("движок без живого ввода: процесс кончился на вопросе, ответ из окна «Терминал» продолжает ту же сессию по id в том же запуске", async () => {
  const s = await scenario();
  const id = "SPR-1-C-ASK";
  await s.mk(id, "c/**");
  await s.api("POST", "runners", { count: 1, engine: "fakeresume" });
  await until(async () => (await live(s, id)).state === "waiting", "сессия ждёт ответа");
  assert.equal((await live(s, id)).mode, "resume");
  const r = await s.api("POST", `tasks/${id}/live/input`, { text: "зелёный" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(LiveInputResultSchema.parse(r.body).delivered, "answer", "сообщение в ожидании — ответ на вопрос");
  await s.waitIdle();
  const t = await s.task(id);
  assert.ok(t.status === "review" || t.status === "done", `задача закрыта: ${t.status}`);
  assert.match(answerFile(s, id), /«зелёный»/);
  const list = await runs(s, id);
  assert.equal(list.length, 1, "одна запись запуска: продолжение внутри него");
  const log = await runLog(s, list[0]!.run.id);
  assert.ok(log.some((l) => l.includes("продолжаю сессию fake-session-SPR-1-C-ASK")), "продолжена та же сессия по id");
  assert.equal(list[0]!.run.engine_session_id, `fake-session-${id}`);
});

test("процесс умер и ожидание истекло: ответ потом продолжает ту же сессию по id новым запуском", async () => {
  const s = await scenario();
  liveSessionEnv.minuteMs = 40;
  await s.api("PUT", "/api/engines/run-limits", { live_wait_min: 1 });
  const id = "SPR-1-D-ASK";
  await s.mk(id, "d/**");
  await s.api("POST", "runners", { count: 1, engine: "fakeresume" });
  await s.waitIdle();
  liveSessionEnv.minuteMs = 60_000;
  assert.equal((await s.task(id)).status, "hold");
  await s.api("POST", `tasks/${id}/answer`, { text: "жёлтый" });
  await s.api("POST", "runners", { count: 1, engine: "fakeresume" });
  await s.waitIdle();
  const t = await s.task(id);
  assert.ok(t.status === "review" || t.status === "done", `задача закрыта: ${t.status}`);
  const list = await runs(s, id);
  assert.equal(list.length, 2);
  const log = await runLog(s, list.at(-1)!.run.id);
  assert.ok(log.some((l) => l.includes(`продолжаю сессию fake-session-${id}`)), "второй запуск — продолжение по id, не с нуля");
  assert.match(answerFile(s, id), /жёлтый/);
});

test("сообщение владельца посреди работы уходит в живой процесс сразу", async () => {
  const s = await scenario();
  const id = "SPR-1-E-TALK";
  await s.mk(id, "e/**");
  await s.api("POST", "runners", { count: 1, engine: "fakelive" });
  await until(async () => (await live(s, id)).state === "running", "сессия работает");
  // без сессии писать некуда — 409; у этой задачи сессия есть
  const r = await s.api("POST", `tasks/${id}/live/input`, { text: "стоп, делай иначе" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // процесс мог ещё не подключить ввод: тогда сообщение ждёт в очереди и уходит в него при подключении
  assert.ok(["live", "queued"].includes(LiveInputResultSchema.parse(r.body).delivered));
  await s.waitIdle();
  assert.match(answerFile(s, id), /стоп, делай иначе/, "агент получил сообщение в том же процессе");
  const t = await s.task(id);
  assert.ok(t.events.some((e) => e.who === "owner" && e.text.includes("стоп, делай иначе")), "сообщение — в журнале задачи");
  const feed = await s.api("GET", `runs/${(await runs(s, id))[0]!.run.id}/feed`);
  assert.equal(feed.status, 200, JSON.stringify(feed.body));
  assert.ok(feed.body.items.some((it: { kind: string; text: string }) => it.kind === "owner" && it.text.includes("стоп, делай иначе")), "в ленте «Терминал» — пункт владельца");
});

test("пустое сообщение — 400; нет живой сессии и задача не на паузе — 409; «Остановить» без сессии — 409", async () => {
  const s = await scenario();
  await s.mk("SPR-1-F-ONE", "f/**");
  assert.equal((await s.api("POST", "tasks/SPR-1-F-ONE/live/input", { text: "  " })).status, 400);
  assert.equal((await s.api("POST", "tasks/SPR-1-F-ONE/live/input", { text: "привет" })).status, 409);
  assert.equal((await s.api("POST", "tasks/SPR-1-F-ONE/live/stop")).status, 409);
  assert.equal((await s.api("POST", "tasks/SPR-1-F-ONE/live/continue")).status, 409);
  assert.deepEqual(await live(s, "SPR-1-F-ONE"), { live: false });
});

test("сторож запуска: ожидание владельца — не тишина и не время запуска", (t) => {
  const real = { ...watchdogEnv };
  const c = { at: 1_000_000 };
  watchdogEnv.now = () => c.at;
  watchdogEnv.tickMs = 60_000;
  t.after(() => Object.assign(watchdogEnv, real));
  const trips: WatchdogSignal[] = [];
  const w = createRunWatchdog({ maxMin: 10, silentMin: 5 }, (x) => trips.push(x));
  c.at += 3 * 60_000;
  w.check();
  w.wait();
  // полчаса ждём ответа: ни предел тишины (5), ни предел всего запуска (10) не срабатывают
  for (let i = 0; i < 30; i++) {
    c.at += 60_000;
    assert.equal(w.check(), null);
  }
  w.unwait();
  c.at += 4 * 60_000;
  assert.equal(w.check(), null, "тишина после ожидания отсчитывается заново");
  c.at += 2 * 60_000;
  const s = w.check();
  assert.equal(s?.kind, "silent");
  w.stop();
  assert.equal(trips.length, 1);
});

test("«Остановить» и «Продолжить»: ход прерывается, сессия ждёт; истечение после остановки ставит паузу", async () => {
  const s = await scenario();
  const id = "SPR-1-G-ONE";
  await s.mk(id, "g/**");
  assert.equal((await s.api("POST", `tasks/${id}/take`, { agent: "w1" })).status, 200);
  const bus = new EventBus();
  const states: string[] = [];
  bus.on((e) => {
    if (e.type === "live.state") states.push(e.session.state ?? "закрыта");
  });
  const feed: string[] = [];
  let waits = 0;
  let unwaits = 0;
  const live = new LiveSession({
    db: s.db, board: createBoard({ db: s.db, bus }), bus, projectId: s.projectId, taskId: id, agent: "w1", engine: "fake",
    runId: 1, mode: "stdin", waitMin: 1, watch: { wait: () => waits++, unwait: () => unwaits++ },
    feed: (type, text) => feed.push(`${type}: ${text}`), log: () => {},
  });
  t0: {
    const written: { text: string; now: boolean }[] = [];
    const off = live.input.attach((text, o) => written.push({ text, now: o?.now === true }));
    live.stop();
    assert.deepEqual(written, [{ text: STOP_PROMPT, now: true }], "«Остановить» прерывает ход сообщением priority now");
    off();
    const next = live.idle();
    assert.equal(live.view().state, "paused");
    assert.equal(waits, 1, "сторож не считает ожидание");
    assert.equal(live.cont(), true);
    assert.equal(await next, CONTINUE_PROMPT);
    assert.equal(unwaits, 1);
    assert.equal(live.view().state, "running");
    break t0;
  }
  // режим resume: «Остановить» прерывает текущий процесс; истечение ожидания — пауза от имени агента
  liveSessionEnv.minuteMs = 30;
  const turn = new AbortController();
  live.turnAbort = turn;
  live.stop();
  assert.ok(turn.signal.aborted, "ход без живого ввода прерван");
  assert.equal(await live.idle(), null, "продолжения не было — сессия закрывается");
  liveSessionEnv.minuteMs = 60_000;
  const t = await s.task(id);
  assert.equal(t.status, "hold");
  assert.match(t.hold_reason ?? "", /остановил агента в окне «Терминал»/);
  assert.equal(await live.idle(), null, "после истечения больше не ждёт");
  live.close();
  assert.ok(states.includes("paused") && states.at(-1) === "закрыта");
  assert.ok(feed.some((f) => f.includes("ожидание владельца истекло")));
});
