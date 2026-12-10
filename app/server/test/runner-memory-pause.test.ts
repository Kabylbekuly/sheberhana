import { test } from "node:test";
import assert from "node:assert/strict";
import type { MemoryPressure } from "@sheberhana/shared";
import { createMemoryPause, launchPause, pauseFields, runnerPause } from "../src/runner/memory-pause.ts";
import type { PauseBook, PauseTarget } from "../src/runner/memory-pause.ts";

// Контроллер паузы по памяти: часы, показание памяти и сигналы подменены, шаги — вручную через tick().

const S = 1000;

function rig(over: { kill?: (pid: number, sig: NodeJS.Signals) => void } = {}) {
  let t = 0;
  let pressure: MemoryPressure | undefined = "normal";
  const sent: string[] = [];
  const mp = createMemoryPause({
    probe: () => pressure,
    now: () => t,
    kill: (pid, sig) => {
      sent.push(`${sig}:${pid}`);
      over.kill?.(pid, sig);
    },
    // таймер не нужен: шаги зовём сами
    tickMs: 3_600_000,
  });
  return {
    mp,
    sent,
    at: (ms: number) => void (t = ms),
    set: (p: MemoryPressure | undefined) => void (pressure = p),
  };
}

let nextRun = 1;
function target(name: string, pid: number, o: Partial<PauseTarget> = {}) {
  const changes: [boolean, number][] = [];
  const logs: string[] = [];
  const ac = new AbortController();
  const t: PauseTarget = {
    projectId: 1,
    name,
    since: "2026-12-10 10:00:00",
    runId: nextRun++,
    pid,
    signal: ac.signal,
    onChange: (p, at) => changes.push([p, at]),
    log: (l) => logs.push(l),
    ...o,
  };
  return { t, changes, logs, ac };
}

test("граница N: 59 999 мс critical подряд — пауза нет, 60 000 — SIGSTOP группе (-pid)", (t) => {
  const r = rig();
  const a = target("dev-1", 101);
  t.after(r.mp.register(a.t));
  r.set("critical");
  r.at(0);
  r.mp.tick();
  r.at(59_999);
  r.mp.tick();
  assert.deepEqual(r.sent, []);
  assert.deepEqual(a.changes, []);
  r.at(60_000);
  r.mp.tick();
  assert.deepEqual(r.sent, ["SIGSTOP:101"]);
  assert.deepEqual(a.changes, [[true, 60_000]]);
  assert.match(a.logs.join("\n"), /остановлена/);
});

test("краткий всплеск, warn и неизвестное показание обнуляют отсчёт critical", (t) => {
  for (const reset of ["normal", "warn", undefined] as const) {
    const r = rig();
    const a = target("dev-1", 101);
    t.after(r.mp.register(a.t));
    r.set("critical");
    r.at(0);
    r.mp.tick();
    r.set(reset);
    r.at(59 * S);
    r.mp.tick();
    r.set("critical");
    r.at(60 * S);
    r.mp.tick();
    // отсчёт пошёл заново с 60 с
    r.at(119_999);
    r.mp.tick();
    assert.deepEqual(r.sent, [], `сброс ${String(reset)}`);
    r.at(120_000);
    r.mp.tick();
    assert.deepEqual(r.sent, ["SIGSTOP:101"], `сброс ${String(reset)}`);
  }
});

test("без critical (warn, normal, ошибка пробы) пауза не ставится сколько бы ни прошло", (t) => {
  const r = rig();
  const a = target("dev-1", 101);
  t.after(r.mp.register(a.t));
  for (const p of ["warn", "normal", undefined] as const) {
    r.set(p);
    r.at(r.mp.state().registered * 10 * 60 * S + Math.random());
    r.mp.tick();
  }
  const bad = createMemoryPause({ probe: () => { throw new Error("vm_stat"); }, now: () => 1e9, kill: () => assert.fail("сигнал при ошибке пробы"), tickMs: 3_600_000 });
  const x = target("dev-2", 202);
  t.after(bad.register(x.t));
  bad.tick();
  bad.tick();
  assert.deepEqual(r.sent, []);
  assert.deepEqual(a.changes, []);
});

test("младший — с наибольшим since среди всех проектов; один critical — одна пауза", (t) => {
  const r = rig();
  const old = target("dev-1", 101, { projectId: 1, since: "2026-12-10 09:00:00" });
  const young = target("dev-1", 202, { projectId: 2, since: "2026-12-10 09:00:02" });
  const mid = target("dev-2", 303, { projectId: 1, since: "2026-12-10 09:00:01" });
  for (const x of [old, young, mid]) t.after(r.mp.register(x.t));
  r.set("critical");
  r.at(0);
  r.mp.tick();
  r.at(60 * S);
  r.mp.tick();
  assert.deepEqual(r.sent, ["SIGSTOP:202"]);
  // critical держится десять минут: второго не останавливаем, сигналы не повторяются
  for (let m = 2; m <= 10; m++) {
    r.at(m * 60 * S);
    r.mp.tick();
  }
  assert.deepEqual(r.sent, ["SIGSTOP:202"]);
  assert.deepEqual(young.changes.length, 1);
  assert.deepEqual(old.changes, []);
  assert.deepEqual(mid.changes, []);
});

test("равные since — младше тот, кто зарегистрирован позже", (t) => {
  const r = rig();
  const first = target("dev-1", 101);
  const second = target("dev-2", 202);
  t.after(r.mp.register(first.t));
  t.after(r.mp.register(second.t));
  r.set("critical");
  r.at(0);
  r.mp.tick();
  r.at(60 * S);
  r.mp.tick();
  assert.deepEqual(r.sent, ["SIGSTOP:202"]);
});

test("возобновление: 29 999 мс normal — ещё нет, 30 000 — SIGCONT той же группе; warn и critical сбрасывают отсчёт", (t) => {
  const r = rig();
  const a = target("dev-1", 101);
  const b = target("dev-2", 202);
  t.after(r.mp.register(a.t));
  t.after(r.mp.register(b.t));
  r.set("critical");
  r.at(0);
  r.mp.tick();
  r.at(60 * S);
  r.mp.tick();
  assert.deepEqual(r.sent, ["SIGSTOP:202"]);
  r.set("normal");
  r.at(100 * S);
  r.mp.tick();
  r.set("warn");
  r.at(120 * S);
  r.mp.tick();
  r.set("normal");
  r.at(130 * S);
  r.mp.tick();
  r.at(130 * S + 29_999);
  r.mp.tick();
  assert.deepEqual(r.sent, ["SIGSTOP:202"]);
  // critical посреди разгрузки: пауза остаётся, отсчёт нормы заново
  r.set("critical");
  r.at(160 * S);
  r.mp.tick();
  r.set("normal");
  r.at(161 * S);
  r.mp.tick();
  r.at(161 * S + 29_999);
  r.mp.tick();
  assert.deepEqual(r.sent, ["SIGSTOP:202"]);
  r.at(191 * S);
  r.mp.tick();
  assert.deepEqual(r.sent, ["SIGSTOP:202", "SIGCONT:202"]);
  assert.deepEqual(b.changes, [[true, 60_000], [false, 191_000]]);
  assert.deepEqual(a.changes, []);
  // повторные тики после возобновления сигналов не шлют
  r.at(400 * S);
  r.mp.tick();
  assert.equal(r.sent.length, 2);
  // и новая пауза требует новых 60 с critical
  r.set("critical");
  r.at(500 * S);
  r.mp.tick();
  r.at(559_999);
  r.mp.tick();
  assert.equal(r.sent.length, 2);
  r.at(560 * S);
  r.mp.tick();
  assert.deepEqual(r.sent.at(-1), "SIGSTOP:202");
});

test("SIGSTOP не удался (EPERM): состояние паузы не меняется, сбой пишется один раз, следующий тик повторяет", (t) => {
  let fail = true;
  const r = rig({
    kill: () => {
      if (fail) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    },
  });
  const a = target("dev-1", 101);
  t.after(r.mp.register(a.t));
  r.set("critical");
  r.at(0);
  r.mp.tick();
  r.at(60 * S);
  r.mp.tick();
  r.at(65 * S);
  r.mp.tick();
  assert.deepEqual(a.changes, [], "ложной паузы нет");
  assert.equal(r.mp.state().paused, null);
  assert.equal(a.logs.filter((l) => /SIGSTOP/.test(l)).length, 1);
  fail = false;
  r.at(70 * S);
  r.mp.tick();
  assert.deepEqual(a.changes, [[true, 70_000]]);
  assert.equal(r.mp.state().paused?.pid, 101);
});

test("SIGSTOP → ESRCH: регистрация убрана, без паузы; пробуем следующего по возрасту", (t) => {
  const r = rig({
    kill: (pid) => {
      if (pid === 202) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    },
  });
  const old = target("dev-1", 101, { since: "2026-12-10 09:00:00" });
  const gone = target("dev-2", 202, { since: "2026-12-10 09:00:05" });
  t.after(r.mp.register(old.t));
  r.mp.register(gone.t);
  r.set("critical");
  r.at(0);
  r.mp.tick();
  r.at(60 * S);
  r.mp.tick();
  assert.deepEqual(gone.changes, []);
  assert.equal(r.mp.state().registered, 1);
  assert.deepEqual(old.changes, [[true, 60_000]]);
  // к исчезнувшему pid больше не обращаемся
  r.set("normal");
  r.at(61 * S);
  r.mp.tick();
  r.at(91 * S);
  r.mp.tick();
  assert.equal(r.sent.filter((s) => s.endsWith(":202")).length, 1);
});

test("SIGCONT: ESRCH закрывает паузу (группы нет), иной сбой оставляет паузу и повторяется", (t) => {
  let mode: "ok" | "esrch" | "eperm" = "eperm";
  const r = rig({
    kill: (_pid, sig) => {
      if (sig !== "SIGCONT") return;
      if (mode === "eperm") throw Object.assign(new Error("denied"), { code: "EPERM" });
      if (mode === "esrch") throw Object.assign(new Error("gone"), { code: "ESRCH" });
    },
  });
  const a = target("dev-1", 101);
  t.after(r.mp.register(a.t));
  r.set("critical");
  r.at(0);
  r.mp.tick();
  r.at(60 * S);
  r.mp.tick();
  r.set("normal");
  r.at(61 * S);
  r.mp.tick();
  r.at(91 * S);
  r.mp.tick();
  assert.equal(r.mp.state().paused?.pid, 101, "SIGCONT не прошёл — пауза остаётся");
  assert.deepEqual(a.changes, [[true, 60_000]]);
  mode = "esrch";
  r.at(96 * S);
  r.mp.tick();
  assert.equal(r.mp.state().paused, null);
  assert.deepEqual(a.changes.at(-1), [false, 96_000]);
});

test("новый onStart заменяет регистрацию: SIGCONT остановленной старой группе, новая не заморожена", (t) => {
  const r = rig();
  const first = target("dev-1", 101);
  t.after(r.mp.register(first.t));
  r.set("critical");
  r.at(0);
  r.mp.tick();
  r.at(60 * S);
  r.mp.tick();
  const second = target("dev-1", 202);
  t.after(r.mp.register(second.t));
  assert.deepEqual(r.sent, ["SIGSTOP:101", "SIGCONT:101"]);
  assert.deepEqual(first.changes.at(-1), [false, 60_000]);
  assert.equal(r.mp.state().registered, 1);
  assert.equal(r.mp.state().paused, null);
  // снятие старой регистрации после замены — ничего не трогает; новый запуск не наследует паузу
  r.set("normal");
  r.at(61 * S);
  r.mp.tick();
  assert.equal(r.sent.filter((s) => s.endsWith(":202")).length, 0);
});

test("снятие регистрации и отмена запуска размораживают группу; после снятия к pid не обращаемся", (t) => {
  const r = rig();
  const a = target("dev-1", 101);
  const release = r.mp.register(a.t);
  r.set("critical");
  r.at(0);
  r.mp.tick();
  r.at(60 * S);
  r.mp.tick();
  // отмена: SIGTERM остановленному процессу не дойдёт, пока его не разморозят
  a.ac.abort();
  assert.deepEqual(r.sent, ["SIGSTOP:101", "SIGCONT:101"]);
  assert.deepEqual(a.changes.at(-1), [false, 60_000]);
  release();
  release();
  assert.equal(r.mp.state().registered, 0);
  r.at(500 * S);
  r.mp.tick();
  r.at(600 * S);
  r.mp.tick();
  assert.equal(r.sent.length, 2);

  // выход при остановленной группе
  const b = target("dev-2", 202);
  const releaseB = r.mp.register(b.t);
  r.at(700 * S);
  r.mp.tick();
  r.at(760 * S);
  r.mp.tick();
  assert.equal(r.sent.at(-1), "SIGSTOP:202");
  releaseB();
  assert.equal(r.sent.at(-1), "SIGCONT:202");
  assert.deepEqual(b.changes.at(-1), [false, 760_000]);
  // SIGCONT при снятии не прошёл (EPERM): интервал паузы всё равно закрыт
  const r2 = rig({ kill: (_p, sig) => { if (sig === "SIGCONT") throw Object.assign(new Error("denied"), { code: "EPERM" }); } });
  const c = target("dev-3", 303);
  const releaseC = r2.mp.register(c.t);
  r2.set("critical");
  r2.at(0);
  r2.mp.tick();
  r2.at(60 * S);
  r2.mp.tick();
  releaseC();
  assert.deepEqual(c.changes.at(-1), [false, 60_000]);
  assert.equal(r2.mp.state().paused, null);
});

test("чужое не регистрируется: pid ≤ 1, не целый, уже отменённый запуск", (t) => {
  const r = rig();
  for (const pid of [0, 1, -5, 1.5, Number.NaN]) {
    t.after(r.mp.register(target("dev-1", pid).t));
  }
  const ab = target("dev-2", 202);
  ab.ac.abort();
  r.mp.register(ab.t);
  assert.equal(r.mp.state().registered, 0);
  r.set("critical");
  r.at(0);
  r.mp.tick();
  r.at(600 * S);
  r.mp.tick();
  assert.deepEqual(r.sent, []);
});

test("stop(): размораживает остановленную группу и очищает регистрации", () => {
  const r = rig();
  const a = target("dev-1", 101);
  r.mp.register(a.t);
  r.set("critical");
  r.at(0);
  r.mp.tick();
  r.at(60 * S);
  r.mp.tick();
  r.mp.stop();
  assert.deepEqual(r.sent, ["SIGSTOP:101", "SIGCONT:101"]);
  assert.equal(r.mp.state().registered, 0);
});

test("таймер идёт, пока есть регистрации, и снимается после последней", async () => {
  let probes = 0;
  const mp = createMemoryPause({ probe: () => (probes++, "normal"), tickMs: 5, kill: () => {} });
  const a = target("dev-1", 101);
  const release = mp.register(a.t);
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(probes >= 3, `опросов: ${probes}`);
  release();
  const after = probes;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(probes, after, "после снятия последней регистрации опроса нет");
});

test("учёт пауз исполнителя и запуска: интервал, сумма, текущий не входит в сумму", () => {
  const book: PauseBook = {};
  const sentTo: PauseTarget[] = [];
  const fakeCtl = { register: (t: PauseTarget) => (sentTo.push(t), () => {}) } as unknown as Parameters<typeof runnerPause>[0];
  const rp = runnerPause(fakeCtl, { projectId: 3, name: "dev-9", since: "2026-12-10 10:00:00" }, book);
  let clock = 1_000_000;
  const flips: boolean[] = [];
  const lp = launchPause(rp, { runId: 5, signal: new AbortController().signal, log: () => {}, changed: (p) => flips.push(p), now: () => clock });
  lp.start(4242);
  const reg = sentTo[0]!;
  assert.equal(reg.projectId, 3);
  assert.equal(reg.name, "dev-9");
  assert.equal(reg.pid, 4242);
  assert.equal(reg.runId, 5);
  assert.deepEqual(pauseFields(book), {});
  reg.onChange(true, 1_000_000);
  assert.equal(pauseFields(book).memory_paused_since !== undefined, true);
  assert.equal(pauseFields(book).memory_paused_ms, undefined, "текущий интервал в сумму не входит");
  clock = 1_007_500;
  assert.equal(lp.ms(), 7500, "идущая пауза входит в счёт запуска");
  reg.onChange(false, 1_007_500);
  assert.deepEqual(pauseFields(book), { memory_paused_ms: 7500 });
  clock = 1_100_000;
  assert.equal(lp.ms(), 7500);
  // вторая пауза складывается; новый запуск начинает со своего нуля, исполнитель — копит
  reg.onChange(true, 1_100_000);
  reg.onChange(false, 1_102_000);
  assert.deepEqual(pauseFields(book), { memory_paused_ms: 9500 });
  assert.equal(lp.ms(), 9500);
  assert.deepEqual(flips, [true, false, true, false]);
  const lp2 = launchPause(rp, { runId: 6, signal: new AbortController().signal, log: () => {}, changed: () => {}, now: () => clock });
  assert.equal(lp2.ms(), 0);
  // повторное «снято» без паузы ничего не меняет
  reg.onChange(false, 1_103_000);
  assert.deepEqual(pauseFields(book), { memory_paused_ms: 9500 });
  // без контроллера (нет памяти машины) запуск работает как раньше
  const none = launchPause(undefined, { runId: 7, signal: new AbortController().signal, log: () => {}, changed: () => {} });
  none.start(1);
  none.end();
  assert.equal(none.ms(), 0);
});
