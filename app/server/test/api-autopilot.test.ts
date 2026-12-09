import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { AUTOPILOT_WHO, CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { MergeResult } from "@sheberhana/shared";
import { API_DIR, loadApiModules } from "../src/api/app.ts";
import { register, registerAutopilot } from "../src/api/autopilot.ts";
import type { AutopilotApiOptions } from "../src/api/autopilot.ts";
import type { ApiContext } from "../src/api/context.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { getAuditMeta } from "../src/core/audit.ts";
import { createBoard } from "../src/core/board.ts";
import type { DoneGuards } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { deleteAutomation, insertAutomation, updateAutomation } from "../src/db/automations.ts";
import { claimAction, disableAutopilot, finishAction, getAutopilot, listActions, setAutopilot } from "../src/db/autopilot.ts";
import { openDb } from "../src/db/index.ts";
import { getQuestion, insertQuestion } from "../src/db/kb.ts";
import { insertPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { listAttention } from "../src/overview/attention.ts";

const DONE_BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";
const OK: DoneGuards = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };
const ENGINES = { claude: {}, codex: {}, agy: {} };
const A = "SPR-1-SERVER-A";
const KB_TEXT = "Какая база? (lead: SQLite, задача не ждёт)";

async function setup(opts: AutopilotApiOptions & { enabled?: boolean } = {}) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const mkProject = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/api-autopilot-${name}`, check: "" }), "2026-12-02 09:00").id;
  const pid = mkProject("demo");
  if (opts.enabled) setAutopilot(db, pid, { enabled: true });
  const merges: string[] = [];
  /** Проходов по проекту: runner зовёт listRunners один раз на проект за проход. */
  let passes = 0;
  const mergeQueue = {
    async mergeOne(projectId: number, id: string): Promise<MergeResult> {
      merges.push(id);
      board.markMerged(projectId, id, "abcdef1234567", "main");
      return { id, result: "merged", sha: "abcdef1234567", message: "влита" };
    },
  };
  const app = Fastify();
  registerErrorHandler(app);
  const audits: { url: string; meta: unknown }[] = [];
  app.addHook("onResponse", async (req) => {
    const meta = getAuditMeta(req);
    if (meta) audits.push({ url: req.url, meta });
  });
  const ap = registerAutopilot(
    app,
    {
      db,
      board,
      bus,
      mergeQueue,
      listRunners: () => {
        passes++;
        return [];
      },
      engines: ENGINES,
    },
    { debounceMs: opts.debounceMs === undefined ? null : opts.debounceMs, tickMs: opts.tickMs === undefined ? null : opts.tickMs },
  );
  await app.ready();
  const closed = async (id: string) => {
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`src/${id}.ts`], body: DONE_BODY }));
    board.take(pid, id, "dev-1");
    await board.done(pid, id, { review: false, guards: OK });
  };
  const offItems = () => listAttention(db, { runners: [] }).items.filter((i) => i.kind === "automation_off");
  /** Вопрос техлида в плане: пометку «lead: …» автопилот принимает только в вопросе плана. */
  const kbQuestion = () => {
    const plan = insertPlan(db, { project_id: pid, goal: "база", kind: "tasks", engine: "claude", max_turns: 50, created: "2026-12-02 10:00:00" });
    return insertQuestion(db, { project_id: pid, page_id: null, plan_id: plan.id, text: KB_TEXT, asked_by: "lead", created: "2026-12-02 10:30:00" });
  };
  return { db, bus, board, pid, app, ap, merges, audits, closed, mkProject, offItems, kbQuestion, passes: () => passes };
}

/** Ждать условия до timeoutMs (проход по шине и таймеру асинхронный). */
async function until(fn: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return fn();
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("модуль autopilot подключается автозагрузкой папки api/", () => {
  assert.ok(loadApiModules(API_DIR).some((m) => m.name === "autopilot"));
});

test("GET настроек: проекта без строки — выключен с умолчаниями; неизвестный проект — 404", async (t) => {
  const s = await setup();
  t.after(() => s.app.close());
  const res = await s.app.inject({ url: `/api/projects/${s.pid}/autopilot` });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { enabled: false, plan_max: 8, hourly_max: 20, disabled_reason: "", judge_questions: true });
  assert.equal((await s.app.inject({ url: "/api/projects/999/autopilot" })).statusCode, 404);
  assert.equal((await s.app.inject({ url: "/api/projects/abc/autopilot" })).statusCode, 404);
});

test("PUT настроек: частичная правка, аудит autopilot:settings; неверные поля — 400 без записи", async (t) => {
  const s = await setup();
  t.after(() => s.app.close());
  const put = (body: unknown) => s.app.inject({ method: "PUT", url: `/api/projects/${s.pid}/autopilot`, payload: body as object });
  const res = await put({ enabled: true, plan_max: 3, hourly_max: 7 });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { enabled: true, plan_max: 3, hourly_max: 7, disabled_reason: "", judge_questions: true });
  const res2 = await put({ hourly_max: 9 });
  assert.deepEqual(res2.json(), { enabled: true, plan_max: 3, hourly_max: 9, disabled_reason: "", judge_questions: true });
  assert.deepEqual(s.audits.map((a) => a.meta), [
    { target: "autopilot:settings", details: { project_id: s.pid, enabled: true, plan_max: 3, hourly_max: 7, disabled_reason: "", judge_questions: true } },
    { target: "autopilot:settings", details: { project_id: s.pid, enabled: true, plan_max: 3, hourly_max: 9, disabled_reason: "", judge_questions: true } },
  ]);
  for (const bad of [{ hourly_max: 0 }, { hourly_max: 101 }, { plan_max: 1.5 }, { disabled_reason: "x" }, { enabled: "yes" }]) {
    const r = await put(bad);
    assert.equal(r.statusCode, 400, JSON.stringify(bad));
    assert.equal(r.json().error, "bad_request");
  }
  assert.deepEqual(getAutopilot(s.db, s.pid), { enabled: true, plan_max: 3, hourly_max: 9, disabled_reason: "", judge_questions: true });
  // флаг судьи выключается отдельно и не сбрасывается правкой других полей
  assert.equal((await put({ judge_questions: false })).json().judge_questions, false);
  assert.equal((await put({ plan_max: 4 })).json().judge_questions, false);
  assert.equal((await put({ judge_questions: "no" })).statusCode, 400);
  assert.equal((await s.app.inject({ method: "PUT", url: "/api/projects/999/autopilot", payload: { enabled: true } })).statusCode, 404);
});

test("пункт «автопилот выключен» появляется при выключении предохранителем и пропадает после включения через PUT", async (t) => {
  const s = await setup({ enabled: true });
  t.after(() => s.app.close());
  // второй проект: выключен владельцем (без причины) — пункта нет; третий — в архиве с причиной — пункта нет
  const other = s.mkProject("other");
  setAutopilot(s.db, other, { enabled: false });
  const archived = s.mkProject("arch");
  disableAutopilot(s.db, archived, "петля", "2026-12-02 11:00:00");
  s.db.prepare("UPDATE projects SET archived = 1 WHERE id = ?").run(archived);
  assert.deepEqual(s.offItems(), []);

  disableAutopilot(s.db, s.pid, "за час сделано 20 действий", "2026-12-02 12:30:00");
  assert.deepEqual(s.offItems(), [
    {
      kind: "automation_off",
      project_id: s.pid,
      project_name: "demo",
      task_id: null,
      title: null,
      text: "автопилот выключен: за час сделано 20 действий",
      time: "2026-12-02 12:30:00",
      who: AUTOPILOT_WHO,
    },
  ]);
  // фильтр по проекту: чужой проект пункта не видит
  assert.deepEqual(listAttention(s.db, { runners: [], project: other }).items, []);
  // выключенное правило автоматизации в том же проекте — из того же запроса, но свой пункт budget_stop
  const rule = insertAutomation(s.db, {
    project_id: s.pid,
    when: { kind: "task.status", status: "work" },
    then: { kind: "start_role", role: "worker" },
    time: "2026-12-02 09:00:00",
  });
  updateAutomation(s.db, rule.id, { enabled: false, disabled_reason: "петля", updated: "2026-12-02 12:00:00" });
  const both = listAttention(s.db, { runners: [], project: s.pid }).items;
  assert.deepEqual(
    both.map((i) => [i.kind, i.who, i.text]),
    [
      ["budget_stop", `automation:${rule.id}`, `автоматизация №${rule.id} выключена: петля`],
      ["automation_off", AUTOPILOT_WHO, "автопилот выключен: за час сделано 20 действий"],
    ],
  );
  deleteAutomation(s.db, rule.id);

  // GET отдаёт причину; выключение владельцем причину не трогает
  assert.equal((await s.app.inject({ url: `/api/projects/${s.pid}/autopilot` })).json().disabled_reason, "за час сделано 20 действий");
  await s.app.inject({ method: "PUT", url: `/api/projects/${s.pid}/autopilot`, payload: { hourly_max: 30 } });
  assert.equal(s.offItems().length, 1);

  const res = await s.app.inject({ method: "PUT", url: `/api/projects/${s.pid}/autopilot`, payload: { enabled: true } });
  assert.equal(res.json().disabled_reason, "");
  assert.deepEqual(s.offItems(), []);
});

test("GET /api/autopilot/actions: новые сначала, limit, фильтр проекта, без архивных и без данных отмены", async (t) => {
  const s = await setup();
  t.after(() => s.app.close());
  const other = s.mkProject("other");
  const archived = s.mkProject("arch");
  const claim = (pid: number, key: string, created: string) =>
    claimAction(s.db, { project_id: pid, item_kind: "unmerged", action: "merge", item_key: key, task_id: A, created })!;
  const a1 = claim(s.pid, "a1", "2026-12-02 10:00:00");
  const b1 = claim(other, "b1", "2026-12-02 10:05:00");
  const a2 = claim(s.pid, "a2", "2026-12-02 10:10:00");
  const a3 = claim(s.pid, "a3", "2026-12-02 10:10:00"); // то же время — порядок по id
  claim(archived, "z1", "2026-12-02 11:00:00");
  s.db.prepare("UPDATE projects SET archived = 1 WHERE id = ?").run(archived);
  finishAction(s.db, a1.id, "ok", "влито", { question_id: 1 });

  const get = (q: string) => s.app.inject({ url: `/api/autopilot/actions${q}` });
  const ids = async (q: string) => ((await get(q)).json() as { id: number }[]).map((a) => a.id);
  assert.deepEqual(await ids(""), [a3.id, a2.id, b1.id, a1.id]);
  assert.deepEqual(await ids("?limit=2"), [a3.id, a2.id]);
  assert.deepEqual(await ids(`?project=${other}`), [b1.id]);
  assert.deepEqual(await ids(`?project=${s.pid}&limit=1`), [a3.id]);

  const first = ((await get(`?project=${s.pid}`)).json() as Record<string, unknown>[]).find((a) => a.id === a1.id)!;
  assert.equal(first.undoable, true);
  assert.equal(first.text, "влито");
  assert.ok(!("undo" in first), "данные отмены наружу не отдаются");

  // по умолчанию 50
  for (let i = 0; i < 55; i++) claim(other, `many-${i}`, "2026-12-02 09:00:00");
  assert.equal((await ids("")).length, 50);

  for (const q of ["?limit=0", "?limit=501", "?limit=x", "?limit=-1"]) assert.equal((await get(q)).statusCode, 400, q);
  assert.equal((await get("?project=999")).statusCode, 404);
});

test("POST undo: ответ автопилота на вопрос базы отменён (200, аудит), повтор — 409, влитие — 409, нет записи — 404", async (t) => {
  const s = await setup({ enabled: true });
  t.after(() => s.app.close());
  const q = s.kbQuestion();
  await s.closed(A);
  await s.ap.tick();
  assert.equal(getQuestion(s.db, q.id)!.answered_by, AUTOPILOT_WHO);
  const acts = listActions(s.db, s.pid);
  const kb = acts.find((a) => a.action === "answer_kb_question")!;
  const merge = acts.find((a) => a.action === "merge")!;
  assert.deepEqual(s.merges, [A]);

  const undo = (id: number | string) => s.app.inject({ method: "POST", url: `/api/autopilot/actions/${id}/undo` });
  const res = await undo(kb.id);
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.id, kb.id);
  assert.equal(body.undone_by, "owner");
  assert.equal(body.undoable, false);
  assert.ok(!("undo" in body));
  assert.equal(getQuestion(s.db, q.id)!.status, "open");
  assert.deepEqual(
    s.audits.map((a) => a.meta),
    [{ target: `autopilot:action:${kb.id}`, details: { project_id: s.pid, action: "answer_kb_question", task_id: null } }],
  );

  const again = await undo(kb.id);
  assert.equal(again.statusCode, 409);
  assert.deepEqual(again.json(), { error: "conflict", message: "это решение отменить нельзя" });
  const m = await undo(merge.id);
  assert.equal(m.statusCode, 409);
  assert.equal(listActions(s.db, s.pid).find((a) => a.id === merge.id)!.undone_at, null);
  assert.equal((await undo(9999)).statusCode, 404);
  assert.equal((await undo("abc")).statusCode, 404);
  assert.equal(s.audits.length, 1, "отказы не пишут аудит отмены");
});

test("шина: событие задачи запускает проход через задержку; пачка событий — один проход", async (t) => {
  const s = await setup({ enabled: true, debounceMs: 20 });
  t.after(() => s.app.close());
  await s.closed(A); // create/take/done — пачка task.changed/task.event за один такт
  assert.ok(await until(() => s.merges.length === 1), "проход после события");
  await s.ap.idle();
  // влитие само шлёт события — ещё один проход, дальше тишина: проходов ровно два, действие одно
  await pause(60);
  await s.ap.idle();
  assert.equal(s.passes(), 2);
  assert.deepEqual(s.merges, [A]);
  assert.equal(listActions(s.db, s.pid).length, 1);
});

test("выключенный автопилот: событие шины не создаёт действий; PUT enabled:false останавливает следующий проход", async (t) => {
  const s = await setup({ enabled: true, debounceMs: 10 });
  t.after(() => s.app.close());
  const off = await s.app.inject({ method: "PUT", url: `/api/projects/${s.pid}/autopilot`, payload: { enabled: false } });
  assert.equal(off.json().enabled, false);
  await s.closed(A);
  s.kbQuestion();
  s.bus.emit({ type: "kb.changed", project_id: s.pid, page_id: null });
  await pause(80);
  await s.ap.idle();
  assert.deepEqual(listActions(s.db, s.pid), []);
  assert.deepEqual(s.merges, []);
  // включение через PUT само запускает проход (без новых событий задач)
  await s.app.inject({ method: "PUT", url: `/api/projects/${s.pid}/autopilot`, payload: { enabled: true } });
  assert.ok(await until(() => listActions(s.db, s.pid).length === 2), "проход после включения");
});

test("таймер: проход без событий шины (вопрос базы знаний)", async (t) => {
  const s = await setup({ enabled: true, tickMs: 15 });
  t.after(() => s.app.close());
  const q = s.kbQuestion();
  assert.ok(await until(() => getQuestion(s.db, q.id)!.answered_by === AUTOPILOT_WHO), "таймер запустил проход");
});

test("после закрытия приложения ни шина, ни таймер проход не запускают", async () => {
  const s = await setup({ enabled: true, debounceMs: 5, tickMs: 5 });
  await s.app.close();
  const q = s.kbQuestion();
  s.bus.emit({ type: "kb.changed", project_id: s.pid, page_id: null });
  await pause(60);
  assert.equal(getQuestion(s.db, q.id)!.status, "open");
  assert.deepEqual(listActions(s.db, s.pid), []);
});

test("закрытие во время задержки после события: отложенный проход снят", async () => {
  const s = await setup({ enabled: true, debounceMs: 30 });
  const q = s.kbQuestion();
  s.bus.emit({ type: "kb.changed", project_id: s.pid, page_id: null });
  await s.app.close();
  await pause(80);
  assert.equal(getQuestion(s.db, q.id)!.status, "open");
});

test("события, не меняющие «Ждёт меня» (уведомления, чат), прохода не запускают", async (t) => {
  const s = await setup({ enabled: true, debounceMs: 5 });
  t.after(() => s.app.close());
  const q = s.kbQuestion();
  s.bus.emit({ type: "room.typing", project_id: s.pid, room_id: 1, topic_num: null, writing: [] });
  await pause(50);
  assert.equal(getQuestion(s.db, q.id)!.status, "open");
});

test("register(app, ctx): собирает автопилот из ctx (pool.list), маршруты работают, закрытие снимает подписку", async () => {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/api-autopilot-ctx", check: "" }), "2026-12-02 09:00").id;
  const listed: number[] = [];
  const ctx = {
    db,
    bus,
    board,
    engines: ENGINES,
    mergeQueue: { mergeOne: async () => ({ id: A, result: "merged", sha: "x", message: "" }) },
    swarm: { start: () => {} },
    pool: {
      list: (p: number) => {
        listed.push(p);
        return [];
      },
      waitTaskFree: async () => null,
    },
  } as unknown as ApiContext;
  const app = Fastify();
  registerErrorHandler(app);
  register(app, ctx);
  await app.ready();
  const res = await app.inject({ method: "PUT", url: `/api/projects/${pid}/autopilot`, payload: { enabled: true } });
  assert.equal(res.statusCode, 200);
  // включение планирует проход через DEBOUNCE_MS; закрытие его снимает — pool.list не вызван
  await app.close();
  assert.deepEqual(listed, []);
});
