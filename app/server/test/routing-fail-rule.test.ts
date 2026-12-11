import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, DEFAULT_FAIL_RULE, FailRuleStatSchema } from "@sheberhana/shared";
import type { FailRuleSettings, Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertPlan, updatePlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { setLimitHit } from "../src/db/quota.ts";
import { setReliabilitySettings } from "../src/db/fallback.ts";
import { addEvent, getTask, insertTask } from "../src/db/tasks.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { RESTARTED } from "../src/planning/planner.ts";
import { PLAN_RESTARTED, failRuleNote, failRuleStats } from "../src/routing/fail-rule.ts";

type Db = ReturnType<typeof openDb>;
const T0 = "2026-12-10 10:00";
const NOW = "2026-12-12 12:00:00";
const QUIT = "auto-1 завершился, не закрыв задачу";
const KEY = "qwen/qwen4-max";

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-fail-rule" }), T0).id;
  return { db, pid };
}

interface RunOpts {
  engine?: string;
  model?: string | null;
  started?: string;
  /** null — запуск ещё идёт. */
  finished?: string | null;
  status?: string;
  usage?: string | null;
  events?: string[];
}

let seq = 0;
function addRun(db: Db, pid: number, o: RunOpts = {}): number {
  const task = `SPR-1-SERVER-T${++seq}`;
  if (!getTask(db, pid, task)) {
    const t: Task = {
      id: task, project_id: pid, title: "Заголовок", sprint: 1, area: "SERVER", priority: "P1", status: "new",
      branch: `task/${task}`, scope: [], depends_on: [], check: "", cost: 0, tokens: 0, returns: 0, created: T0, updated: T0,
    };
    insertTask(db, t, "");
  }
  const started = o.started ?? "2026-12-10 10:00:00";
  const r = insertRun(db, {
    project_id: pid, task_id: task, agent: "auto-1", role: "worker", engine: o.engine ?? "qwen",
    ...(o.model === null ? {} : { model: o.model ?? "qwen4-max" }), started,
  });
  if (o.finished === null) return r.id;
  const finished = o.finished ?? addMinute(started);
  finishRun(db, r.id, { finished, status: o.status ?? "ok", exit_code: 0, seconds: 60 });
  for (const text of o.events ?? []) addEvent(db, pid, task, finished.slice(0, 16), "sheber", text);
  if (o.usage !== null) insertUsage(db, { run_id: r.id, status: o.usage ?? "success", turns: 1, input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m" });
  return r.id;
}

/** started + 1 минута (минуты в данных теста < 59). */
function addMinute(t: string): string {
  return `${t.slice(0, 14)}${String(Number(t.slice(14, 16)) + 1).padStart(2, "0")}${t.slice(16)}`;
}

interface LeadOpts {
  engine?: string;
  model?: string;
  status?: string;
  usage?: string | null;
  plan?: { status: "ready" | "failed" | "stopped"; error?: string } | null;
}

function addLead(db: Db, pid: number, o: LeadOpts = {}): number {
  const started = "2026-12-11 09:00:00";
  const engine = o.engine ?? "qwen";
  const model = o.model ?? "qwen4-max";
  const r = insertRun(db, { project_id: pid, task_id: null, agent: "lead", role: "lead", engine, model, started });
  finishRun(db, r.id, { finished: "2026-12-11 09:05:00", status: o.status ?? "ok", exit_code: 0, seconds: 300 });
  if (o.usage !== null) insertUsage(db, { run_id: r.id, status: o.usage ?? "success", turns: 1, input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m" });
  if (o.plan !== null) {
    const p = insertPlan(db, { project_id: pid, goal: "цель", engine, model, max_turns: 40, created: started });
    updatePlan(db, p.id, { status: o.plan?.status ?? "ready", run_id: r.id, error: o.plan?.error ?? "", updated: "2026-12-11 09:05:00" });
  }
  return r.id;
}

const rule = (r: Partial<FailRuleSettings> = {}): FailRuleSettings => ({ ...DEFAULT_FAIL_RULE, ...r });
/** n запусков пары, из них fails — «вышел, не закрыв». */
function fill(db: Db, pid: number, n: number, fails: number, o: RunOpts = {}): void {
  for (let i = 0; i < n; i++) addRun(db, pid, { ...o, ...(i < fails ? { events: [QUIT] } : {}) });
}
const stat = (db: Db, r = rule(), key = KEY, now = NOW) => failRuleStats(db, r, now).get(key);

test("20 запусков, 5 «вышел, не закрыв» — доля 0.25, пара отключена; 19 запусков или выключенное правило — нет", () => {
  const { db, pid } = setup();
  fill(db, pid, 19, 5);
  let s = stat(db)!;
  assert.deepEqual([s.runs, s.failures, s.off], [19, 5, false], "меньше min_runs — решения нет");
  addRun(db, pid);
  s = stat(db)!;
  assert.deepEqual([s.days, s.runs, s.failures, s.share, s.off], [7, 20, 5, 0.25, true]);
  FailRuleStatSchema.parse({ days: s.days, runs: s.runs, failures: s.failures, share: s.share, off: s.off, probe_due: s.probe_due });
  assert.equal(stat(db, rule({ enabled: false }))!.off, false);
  assert.equal(stat(db, rule({ max_failure_share: 0.25 }))!.off, false, "доля ровно на пороге — не выше порога");
  assert.equal(stat(db, rule({ min_runs: 21 }))!.off, false);
  db.close();
});

test("лимит, вход, сеть, перегрузка, остановка, зацикливание и идущий запуск не меняют ни runs, ни failures", () => {
  const { db, pid } = setup();
  fill(db, pid, 4, 1);
  addRun(db, pid, { status: "error", usage: null, events: ["лимит движка qwen исчерпан до 2026-12-10 15:00"] });
  addRun(db, pid, { status: "error", usage: null, events: ["движок qwen не запустился (код 1): getaddrinfo ENOTFOUND api"] });
  addRun(db, pid, { status: "error", usage: null, events: ["движок qwen не запустился (код 1): session_changed", "вход в подписку qwen слетел — войдите заново (в терминале qwen), задачи на qwen отложены до входа"] });
  addRun(db, pid, { status: "error", events: ["молчал 25 мин, из них 10 мин машина была перегружена"] });
  addRun(db, pid, { events: [`${QUIT}`, "сбой окружения — один повтор после восстановления (git)"] });
  addRun(db, pid, { status: "stopped", events: [QUIT] });
  addRun(db, pid, { events: ["исполнитель auto-1 остановлен"] });
  addRun(db, pid, { status: "error", events: ["зацикливание: 3 раза подряд один и тот же вызов без правок файлов (Read)"] });
  addRun(db, pid, { finished: null });
  // отказ по входу записан только в db/quota (строки журнала нет)
  const auth = addRun(db, pid, { status: "error", usage: null });
  setLimitHit(db, {
    engine: "qwen", text: "Run /auth to sign in", time: "2026-12-10 10:01:00", until: "2026-12-11 10:01:00", until_known: false,
    project_id: pid, task_id: null, run_id: auth, agent: "auto-1", kind: "auth",
  });
  const s = stat(db)!;
  assert.deepEqual([s.runs, s.failures], [4, 1]);
  db.close();
});

test("сбой пары: error при расходе, потолок ходов и «не запустился» без признаков окружения", () => {
  const { db, pid } = setup();
  addRun(db, pid);
  assert.deepEqual([stat(db)!.runs, stat(db)!.failures], [1, 0], "удачный запуск — только в знаменатель");
  addRun(db, pid, { status: "error" });
  assert.deepEqual([stat(db)!.runs, stat(db)!.failures], [2, 1], "ошибка выполнения");
  addRun(db, pid, { usage: "error_max_turns" });
  assert.deepEqual([stat(db)!.runs, stat(db)!.failures], [3, 2], "потолок ходов");
  // ответ владельца к плану № 76: «не запустился» без лимита, входа, сети и перегрузки — сбой пары
  addRun(db, pid, { status: "error", usage: null, events: ["движок qwen не запустился (код 42): qwen не стартовал"] });
  assert.deepEqual([stat(db)!.runs, stat(db)!.failures], [4, 3]);
  db.close();
});

test("окно: запуск старше days суток не считается; пары и пустая модель считаются раздельно", () => {
  const { db, pid } = setup();
  addRun(db, pid, { started: "2026-12-05 11:59:59", events: [QUIT] });
  addRun(db, pid, { started: "2026-12-05 12:00:01", events: [QUIT] });
  addRun(db, pid, { started: "2026-12-12 12:00:01" });
  assert.deepEqual([stat(db)!.runs, stat(db)!.failures], [1, 1], "ровно 7 суток назад и раньше, а также позже now — мимо");
  assert.equal(stat(db, rule({ days: 6 })), undefined);
  assert.deepEqual([stat(db, rule({ days: 8 }))!.runs, stat(db, rule({ days: 8 }))!.days], [2, 8]);
  addRun(db, pid, { model: null, events: [QUIT] });
  addRun(db, pid, { engine: "claude", model: "opus" });
  const all = failRuleStats(db, rule(), NOW);
  assert.deepEqual([...all.keys()].sort(), ["claude/opus", "qwen/", "qwen/qwen4-max"]);
  assert.deepEqual([all.get("qwen/")!.runs, all.get("qwen/")!.failures, all.get("claude/opus")!.failures], [1, 1, 0]);
  db.close();
});

test("техлид: план failed «не создал ни одной задачи» при расходе — сбой пары; перезапуск, лимит, вход, остановка — нет", () => {
  const { db, pid } = setup();
  assert.equal(PLAN_RESTARTED, RESTARTED);
  addLead(db, pid, { plan: { status: "failed", error: "lead не создал ни одной задачи" } });
  assert.deepEqual([stat(db)!.runs, stat(db)!.failures], [1, 1]);
  addLead(db, pid, { plan: { status: "ready" } });
  assert.deepEqual([stat(db)!.runs, stat(db)!.failures], [2, 1], "готовый план — удача");
  addLead(db, pid, { usage: "error_max_turns", plan: { status: "ready", error: "lead остановился раньше времени (error_max_turns) — план может быть неполным" } });
  assert.deepEqual([stat(db)!.runs, stat(db)!.failures], [3, 2], "потолок ходов");
  addLead(db, pid, { status: "error", usage: null, plan: { status: "failed", error: "движок qwen не ответил (код 42)" } });
  assert.deepEqual([stat(db)!.runs, stat(db)!.failures], [4, 3], "не запустился без признаков окружения");

  addLead(db, pid, { plan: { status: "failed", error: `${RESTARTED}\nlead не создал ни одной задачи` } });
  addLead(db, pid, { status: "stopped", plan: { status: "stopped" } });
  addLead(db, pid, { status: "error", usage: null, plan: { status: "failed", error: "session_changed: Your login credentials are no longer valid. Run /auth to sign in again." } });
  addLead(db, pid, { status: "error", usage: null, plan: { status: "failed", error: "getaddrinfo ENOTFOUND api" } });
  addLead(db, pid, { status: "error", usage: null, plan: null });
  assert.deepEqual([stat(db)!.runs, stat(db)!.failures], [4, 3], "сбои окружения не в счёт");
  assert.equal(stat(db)!.last_started, undefined, "запусков исполнителя у пары нет");
  db.close();
});

test("probe_due: последний запуск исполнителя старше 24 ч — пора пробы, моложе — нет; запуск техлида пробу не сдвигает", () => {
  const { db, pid } = setup();
  fill(db, pid, 20, 5, { started: "2026-12-10 10:00:00" });
  let s = stat(db)!;
  assert.deepEqual([s.off, s.probe_due, s.last_started], [true, true, "2026-12-10 10:00:00"]);
  addLead(db, pid, { plan: { status: "ready" } });
  assert.equal(stat(db)!.probe_due, true);
  addRun(db, pid, { started: "2026-12-11 11:59:59" });
  assert.equal(stat(db)!.probe_due, true, "24 ч и одна секунда назад");
  addRun(db, pid, { started: "2026-12-11 12:00:00", finished: null });
  s = stat(db)!;
  assert.deepEqual([s.off, s.probe_due, s.last_started], [true, false, "2026-12-11 12:00:00"], "идущая проба тоже считается последним запуском");
  assert.equal(stat(db, rule({ enabled: false }))!.probe_due, false, "без отключения пробы нет");
  db.close();
});

test("пара отключена только запусками техлида — проба нужна сразу", () => {
  const { db, pid } = setup();
  for (let i = 0; i < 20; i++) addLead(db, pid, { plan: { status: "failed", error: "lead не создал ни одной задачи" } });
  const s = stat(db)!;
  assert.deepEqual([s.runs, s.failures, s.off, s.probe_due], [20, 20, true, true]);
  db.close();
});

test("ручная пометка «reliable» снимает отключение; «unreliable» правило не меняет", () => {
  const { db, pid } = setup();
  fill(db, pid, 20, 5);
  assert.equal(failRuleStats(db, rule(), NOW, { [KEY]: "reliable" }).get(KEY)!.off, false);
  assert.equal(failRuleStats(db, rule(), NOW, { [KEY]: "reliable" }).get(KEY)!.probe_due, false);
  assert.equal(failRuleStats(db, rule(), NOW, { "qwen/other": "reliable" }).get(KEY)!.off, true);
  assert.equal(failRuleStats(db, rule(), NOW, { [KEY]: "unreliable" }).get(KEY)!.off, true);
  // без аргумента пометки берутся из настроек
  setReliabilitySettings(db, { window: 20, min_runs: 5, max_failure_share: 0.25, overrides: { [KEY]: "reliable" } });
  assert.equal(stat(db)!.off, false);
  db.close();
});

test("failRuleNote — строка для model_reason", () => {
  const s = { days: 7, runs: 116, failures: 67, share: 67 / 116, off: true, probe_due: false };
  assert.equal(failRuleNote("qwen", "qwen4-max", s), "qwen qwen4-max пропущена: сбои 58% за 7 дн. (67 из 116), порог 20%");
  assert.equal(failRuleNote("codex", "", { ...s, days: 3 }, 0.35), "codex пропущена: сбои 58% за 3 дн. (67 из 116), порог 35%");
  assert.equal(failRuleNote("codex", null, s), "codex пропущена: сбои 58% за 7 дн. (67 из 116), порог 20%");
});
