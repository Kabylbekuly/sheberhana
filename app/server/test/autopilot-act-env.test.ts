import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AUTOPILOT_WHO, CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { AutopilotDecision } from "@sheberhana/shared";
import { actEnv, actRepairEnv, actRetryEnv, ENV_RETRY_MAX, undoEnv } from "../src/autopilot/act-env.ts";
import type { ActEnvDeps } from "../src/autopilot/act-env.ts";
import { QUOTE_NOTICE } from "../src/autopilot/act-retry.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { nowSecond } from "../src/core/time.ts";
import { activeEngineFaults, ENGINE_FAULT_MS, engineFaulty, markEngineFault } from "../src/db/engine-faults.ts";
import { setFallback } from "../src/db/fallback.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { setLimitHit } from "../src/db/quota.ts";
import { insertRun } from "../src/db/runs.ts";
import { getTask, getTaskDetail, listTasks, updateTask } from "../src/db/tasks.ts";

const A = "SPR-72-SERVER-STUCK";
const SONNET = "claude-sonnet-5-5";
const OPUS = "claude-opus-5-5";
const ENV_REASON = "сбой окружения, повтор на другом движке не поможет — проверь рабочую копию и инструменты (jev)";
const NOW = new Date("2026-12-09T12:00:00");

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "" }), "2026-12-09 10:00").id;
  const board = createBoard({ db, bus: new EventBus() });
  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`src/${id}.ts`], ...extra }));
  const held = (id: string, extra: Record<string, unknown> = {}, reason = ENV_REASON) => {
    mk(id, extra);
    board.take(pid, id, "dev-1");
    return board.hold(pid, id, reason, "auto");
  };
  const events = (id: string) => getTaskDetail(db, pid, id)!.events;
  const auto = (id: string) => events(id).filter((e) => e.who === AUTOPILOT_WHO).map((e) => e.text);
  const decision = (d: Partial<AutopilotDecision> & Pick<AutopilotDecision, "action">): AutopilotDecision => ({
    item_kind: "hold",
    item_key: `k-${d.action}`,
    project_id: pid,
    task_id: A,
    reason: "запуск с 0 токенов, CLI не отвечает",
    ...d,
  });
  const deps: ActEnvDeps = { db, board, engines: { claude: {}, codex: {} }, now: () => NOW };
  const repairs = () => listTasks(db, pid).filter((t) => t.id.includes("-SERVER-ENV_FIX_"));
  return { db, pid, board, mk, held, events, auto, decision, deps, repairs };
}

const conflict = (re: RegExp) => (e: unknown) => e instanceof BoardError && e.code === "conflict" && re.test(e.message);
const badRequest = (re: RegExp) => (e: unknown) => e instanceof BoardError && e.code === "bad_request" && re.test(e.message);

test("retry_env: пауза на claude/sonnet, в цепочке claude/opus — задача new с opus, sonnet сбойный на 30 мин, отмена возвращает паузу", async () => {
  const { db, pid, board, held, events, auto, decision, deps } = setup();
  setFallback(db, { links: [{ engine: "claude", model: SONNET }, { engine: "claude", model: OPUS }], retries: 1 });
  held(A, { engine: "claude", model: SONNET });
  const res = await actRetryEnv(deps, decision({ action: "retry_env" }));
  const t = getTask(db, pid, A)!;
  assert.equal(t.status, "new");
  assert.equal(t.owner, undefined);
  assert.equal(t.engine, "claude");
  assert.equal(t.model, OPUS);
  assert.match(res.text, new RegExp(`сбой окружения на claude ${SONNET} — повтор на claude ${OPUS}`));
  assert.deepEqual(auto(A), [res.text]);
  // сбойная пара действует 30 минут, другая модель того же движка свободна
  const faults = activeEngineFaults(db, NOW);
  assert.equal(faults.length, 1);
  assert.equal(faults[0]!.engine, "claude");
  assert.equal(faults[0]!.model, SONNET);
  assert.equal(faults[0]!.until, nowSecond(new Date(NOW.getTime() + ENGINE_FAULT_MS)));
  assert.equal(engineFaulty(db, "claude", SONNET, NOW), true);
  assert.equal(engineFaulty(db, "claude", OPUS, NOW), false);
  assert.deepEqual(res.undo, {
    task_id: A,
    status: "hold",
    hold_reason: ENV_REASON,
    hold_source: "auto",
    engine: "claude",
    model: SONNET,
  });

  const back = undoEnv({ db, board }, { project_id: pid, action: "retry_env", undo: res.undo });
  assert.equal(back.text, "автопилот: решение отменено владельцем");
  const u = getTask(db, pid, A)!;
  assert.equal(u.status, "hold");
  assert.equal(u.hold_reason, ENV_REASON);
  assert.equal(u.engine, "claude");
  assert.equal(u.model, SONNET);
  const ev = events(A);
  assert.equal(ev.at(-1)!.kind, "hold_auto");
  assert.equal(ev.at(-2)!.who, AUTOPILOT_WHO);
});

test("retry_env: движок/модель берутся из последнего запуска, а не из полей задачи", async () => {
  const { db, pid, held, decision, deps } = setup();
  setFallback(db, { links: [{ engine: "codex", model: "gpt-6" }, { engine: "claude" }], retries: 1 });
  held(A, { engine: "claude", model: SONNET });
  insertRun(db, { project_id: pid, task_id: A, agent: "dev-1", role: "worker", engine: "codex", model: "gpt-6", started: "2026-12-09 11:00:00" });
  const res = await actRetryEnv(deps, decision({ action: "retry_env" }));
  const t = getTask(db, pid, A)!;
  assert.equal(t.status, "new");
  assert.equal(t.engine, "claude");
  assert.equal(t.model, undefined);
  assert.match(res.text, /сбой окружения на codex gpt-6 — повтор на claude/);
  assert.equal(engineFaulty(db, "codex", "gpt-6", NOW), true);
  assert.equal(engineFaulty(db, "claude", SONNET, NOW), false);
});

test("retry_env: подходящего звена нет — отказ, задача остаётся hold, пометки сбоя нет", async () => {
  // цепочка только из прежней пары
  const s1 = setup();
  setFallback(s1.db, { links: [{ engine: "claude", model: SONNET }], retries: 1 });
  s1.held(A, { engine: "claude", model: SONNET });
  await assert.rejects(actRetryEnv(s1.deps, s1.decision({ action: "retry_env" })), conflict(/нет годного звена/));
  assert.equal(getTask(s1.db, s1.pid, A)!.status, "hold");
  assert.equal(getTask(s1.db, s1.pid, A)!.model, SONNET);
  assert.deepEqual(activeEngineFaults(s1.db, NOW), []);
  assert.deepEqual(s1.auto(A), []);

  // следующее звено уже сбойное
  const s2 = setup();
  setFallback(s2.db, { links: [{ engine: "claude", model: SONNET }, { engine: "claude", model: OPUS }], retries: 1 });
  s2.held(A, { engine: "claude", model: SONNET });
  markEngineFault(s2.db, { engine: "claude", model: OPUS, reason: "сбой" }, NOW);
  await assert.rejects(actRetryEnv(s2.deps, s2.decision({ action: "retry_env" })), conflict(/нет годного звена/));
  assert.equal(getTask(s2.db, s2.pid, A)!.status, "hold");
  assert.equal(activeEngineFaults(s2.db, NOW).length, 1);

  // следующее звено на лимите
  const s3 = setup();
  setFallback(s3.db, { links: [{ engine: "claude", model: SONNET }, { engine: "codex" }], retries: 1 });
  s3.held(A, { engine: "claude", model: SONNET });
  setLimitHit(s3.db, {
    engine: "codex",
    text: "лимит",
    time: nowSecond(NOW),
    until: nowSecond(new Date(NOW.getTime() + 3600_000)),
    until_known: true,
    project_id: s3.pid,
    task_id: A,
    run_id: null,
    agent: "dev-1",
  });
  await assert.rejects(actRetryEnv(s3.deps, s3.decision({ action: "retry_env" })), conflict(/нет годного звена/));
  assert.equal(getTask(s3.db, s3.pid, A)!.status, "hold");
});

test("retry_env: звено без модели на том же движке — та же пара, пропускается; годное следующее берётся", async () => {
  const { db, pid, held, decision, deps } = setup();
  setFallback(db, { links: [{ engine: "claude" }, { engine: "codex" }], retries: 1 });
  held(A, { engine: "claude", model: SONNET });
  const res = await actRetryEnv(deps, decision({ action: "retry_env" }));
  const t = getTask(db, pid, A)!;
  assert.equal(t.engine, "codex");
  assert.equal(t.model, undefined);
  assert.match(res.text, /повтор на codex/);
});

test("repair_env: починка в new (P1, тело с причиной, движком, хвостом лога), исходная new и ждёт её", async (t) => {
  const { db, pid, board, held, auto, decision, deps, repairs } = setup();
  const logsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-envfix-")));
  t.after(() => fs.rmSync(logsDir, { recursive: true, force: true }));
  held(A, { engine: "claude", model: SONNET });
  const run = insertRun(db, { project_id: pid, task_id: A, agent: "dev-1", role: "worker", engine: "claude", model: SONNET, started: "2026-12-09 11:00:00" });
  const lines = Array.from({ length: 60 }, (_, i) => `line-${i}`);
  fs.writeFileSync(path.join(logsDir, `run-${run.id}.log`), lines.join("\n"));
  const res = await actRepairEnv({ ...deps, logsDir }, decision({ action: "repair_env" }));

  const all = repairs();
  assert.equal(all.length, 1);
  const fix = all[0]!;
  assert.match(fix.id, /^SPR-72-SERVER-ENV_FIX_\d{12}$/);
  assert.equal(fix.status, "new");
  assert.equal(fix.priority, "P1");
  assert.equal(fix.title, `Починить окружение: claude ${SONNET}`);
  const body = getTaskDetail(db, pid, fix.id)!.body;
  assert.ok(body.includes(`- задача-источник: ${A}`));
  assert.ok(body.includes(`- движок/модель: claude ${SONNET}`));
  assert.ok(body.includes(QUOTE_NOTICE));
  assert.ok(body.includes(`> ${ENV_REASON}`));
  assert.match(body, /^> line-20$/m);
  assert.match(body, /^> line-59$/m);
  assert.doesNotMatch(body, /^> line-19$/m);
  // без вопроса владельцу — починка сразу в очереди
  assert.equal(getTaskDetail(db, pid, fix.id)!.events.some((e) => e.kind === "hold"), false);

  const src = getTask(db, pid, A)!;
  assert.equal(src.status, "new");
  assert.deepEqual(src.depends_on, [fix.id]);
  assert.deepEqual(auto(A), [res.text]);
  assert.match(res.text, new RegExp(`починка окружения — задача ${fix.id}`));
  assert.equal(res.undo.repair_task_id, fix.id);
  assert.equal(res.undo.repair_created, true);

  // второй раз по той же причине — новой задачи нет, заметка в существующую
  const again = await actRepairEnv({ ...deps, logsDir }, decision({ action: "repair_env", item_key: "k-repair-2" }));
  assert.equal(repairs().length, 1);
  assert.match(again.text, /уже открыта/);
  assert.equal(again.undo.repair_created, false);
  assert.ok(auto(fix.id).some((x) => x.includes(A)));
  assert.deepEqual(getTask(db, pid, A)!.depends_on, [fix.id]);
});

test("repair_env: другая причина — новая починка; без логов — тело без хвоста", async () => {
  const { db, pid, board, held, decision, deps, repairs } = setup();
  held(A, { engine: "claude", model: SONNET });
  await actRepairEnv(deps, decision({ action: "repair_env" }));
  assert.equal(repairs().length, 1);
  assert.ok(getTaskDetail(db, pid, repairs()[0]!.id)!.body.includes("лога запуска нет"));
  // задача снова на паузе, но причина другая (take не берёт задачу с зависимостью — переводим напрямую)
  updateTask(db, pid, A, { status: "work", owner: "dev-1" });
  board.hold(pid, A, "не удалось создать worktree", "auto");
  await actRepairEnv(deps, decision({ action: "repair_env", item_key: "k-repair-other", reason: "worktree не создаётся" }));
  assert.equal(repairs().length, 2);
  const src = getTask(db, pid, A)!;
  assert.equal(src.status, "new");
  assert.equal(src.depends_on.length, 2);
});

test("undo repair_env: исходная снова hold с той же причиной, починка в old", async () => {
  const { db, pid, board, held, events, decision, deps, repairs } = setup();
  held(A, { engine: "claude", model: SONNET });
  const res = await actRepairEnv(deps, decision({ action: "repair_env" }));
  const fix = repairs()[0]!;
  const back = undoEnv({ db, board }, { project_id: pid, action: "repair_env", undo: res.undo });
  assert.equal(back.text, "автопилот: решение отменено владельцем");
  const u = getTask(db, pid, A)!;
  assert.equal(u.status, "hold");
  assert.equal(u.hold_reason, ENV_REASON);
  assert.deepEqual(u.depends_on, []);
  assert.equal(getTask(db, pid, fix.id)!.status, "old");
  const ev = events(A);
  assert.equal(ev.at(-1)!.kind, "hold_auto");
});

test("undo repair_env: починку уже взяли — conflict, ничего не меняется", async () => {
  const { db, pid, board, held, decision, deps, repairs } = setup();
  held(A, { engine: "claude", model: SONNET });
  const res = await actRepairEnv(deps, decision({ action: "repair_env" }));
  const fix = repairs()[0]!;
  board.take(pid, fix.id, "dev-2");
  assert.throws(
    () => undoEnv({ db, board }, { project_id: pid, action: "repair_env", undo: res.undo }),
    conflict(/починка .* взята dev-2/),
  );
  assert.equal(getTask(db, pid, A)!.status, "new");
  assert.equal(getTask(db, pid, fix.id)!.status, "work");
});

test("undo repair_env: исходную уже взяли — conflict, починка не архивируется", async () => {
  const { db, pid, board, held, decision, deps, repairs } = setup();
  held(A, { engine: "claude", model: SONNET });
  const res = await actRepairEnv(deps, decision({ action: "repair_env" }));
  const fix = repairs()[0]!;
  updateTask(db, pid, A, { status: "work", owner: "dev-2" });
  assert.throws(
    () => undoEnv({ db, board }, { project_id: pid, action: "repair_env", undo: res.undo }),
    conflict(/в work/),
  );
  assert.equal(getTask(db, pid, fix.id)!.status, "new");
});

test("undo повторной repair_env: починка не архивируется, исходная снова hold", async () => {
  const { db, pid, board, held, decision, deps, repairs } = setup();
  held(A, { engine: "claude", model: SONNET });
  await actRepairEnv(deps, decision({ action: "repair_env" }));
  const fix = repairs()[0]!;
  // задача снова на паузе с той же причиной, повтор находит открытую починку
  updateTask(db, pid, A, { status: "work", owner: "dev-1" });
  board.hold(pid, A, ENV_REASON, "auto");
  const again = await actRepairEnv(deps, decision({ action: "repair_env", item_key: "k-repair-2" }));
  assert.equal(again.undo.repair_created, false);
  undoEnv({ db, board }, { project_id: pid, action: "repair_env", undo: again.undo });
  assert.equal(getTask(db, pid, A)!.status, "hold");
  assert.equal(getTask(db, pid, fix.id)!.status, "new");
});

test("пауза владельца: отмена retry_env ставит паузу тем же видом (hold_owner)", async () => {
  const { db, pid, board, mk, events, decision, deps } = setup();
  setFallback(db, { links: [{ engine: "claude", model: SONNET }, { engine: "claude", model: OPUS }], retries: 1 });
  mk(A, { engine: "claude", model: SONNET });
  board.take(pid, A, "dev-1");
  board.hold(pid, A, "владелец: подожди", "owner");
  const res = await actRetryEnv(deps, decision({ action: "retry_env" }));
  assert.equal(res.undo.hold_source, "owner");
  undoEnv({ db, board }, { project_id: pid, action: "retry_env", undo: res.undo });
  assert.equal(getTask(db, pid, A)!.hold_reason, "владелец: подожди");
  assert.equal(events(A).at(-1)!.kind, "hold_owner");
});

test("живой исполнитель на задаче — отказ с его именем, задача не тронута", async () => {
  for (const action of ["retry_env", "repair_env"] as const) {
    const { db, pid, board, held, auto, decision, deps, repairs } = setup();
    setFallback(db, { links: [{ engine: "claude", model: SONNET }, { engine: "claude", model: OPUS }], retries: 1 });
    held(A, { engine: "claude", model: SONNET });
    const waitTaskFree = async () => "dev-1";
    await assert.rejects(actEnv({ ...deps, waitTaskFree }, decision({ action })), conflict(/dev-1/));
    assert.equal(getTask(db, pid, A)!.status, "hold");
    assert.deepEqual(auto(A), []);
    assert.deepEqual(repairs(), []);
    assert.deepEqual(activeEngineFaults(db, NOW), []);
  }
});

test("задача в work — отказ; чужое действие — bad_request; отмена без данных — bad_request", async () => {
  const { db, pid, board, mk, held, decision, deps } = setup();
  mk(A);
  board.take(pid, A, "dev-1");
  await assert.rejects(actEnv(deps, decision({ action: "retry_env" })), conflict(/в work/));
  await assert.rejects(actEnv(deps, decision({ action: "merge" })), badRequest(/не действие сбоя окружения/));
  held("SPR-72-SERVER-OTHER", { engine: "claude" });
  assert.throws(() => undoEnv({ db, board }, { project_id: pid, action: "retry_env", undo: null }), badRequest(/нет данных/));
  assert.throws(() => undoEnv({ db, board }, { project_id: pid, action: "merge", undo: {} }), badRequest(/не действие сбоя окружения/));
});

test("retry_env без движка последнего запуска — bad_request, задача не тронута", async () => {
  const { db, pid, held, auto, decision, deps } = setup();
  held(A);
  await assert.rejects(actRetryEnv(deps, decision({ action: "retry_env" })), badRequest(/нет движка/));
  assert.equal(getTask(db, pid, A)!.status, "hold");
  assert.deepEqual(auto(A), []);
});

test("waitTaskFree дождался ухода исполнителя — действие выполняется", async () => {
  const { db, pid, held, decision, deps } = setup();
  setFallback(db, { links: [{ engine: "claude", model: SONNET }, { engine: "claude", model: OPUS }], retries: 1 });
  held(A, { engine: "claude", model: SONNET });
  await actRetryEnv({ ...deps, waitTaskFree: async () => null }, decision({ action: "retry_env" }));
  assert.equal(getTask(db, pid, A)!.status, "new");
  assert.equal(getTask(db, pid, A)!.model, OPUS);
});

test("retry_env: задача уже в new — только движок/модель и заметка, без resume; отмена оставляет new", async () => {
  const { db, pid, board, mk, events, decision, deps } = setup();
  setFallback(db, { links: [{ engine: "claude", model: SONNET }, { engine: "claude", model: OPUS }], retries: 1 });
  mk(A, { engine: "claude", model: SONNET });
  const before = events(A).length;
  const res = await actRetryEnv(deps, decision({ action: "retry_env", item_kind: "stalled" }));
  const t = getTask(db, pid, A)!;
  assert.equal(t.status, "new");
  assert.equal(t.model, OPUS);
  assert.equal(events(A).length, before + 1);
  assert.ok(!events(A).some((e) => e.kind === "resume"));
  assert.deepEqual(res.undo, { task_id: A, status: "new", hold_reason: "", engine: "claude", model: SONNET });
  undoEnv({ db, board }, { project_id: pid, action: "retry_env", undo: res.undo });
  const u = getTask(db, pid, A)!;
  assert.equal(u.status, "new");
  assert.equal(u.model, SONNET);
});

test("ENV_RETRY_MAX: порог повторов до починки — 3", () => {
  assert.equal(ENV_RETRY_MAX, 3);
});
