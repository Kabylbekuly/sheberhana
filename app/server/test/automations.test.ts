import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTOMATION_HOURLY_MAX,
  AutomationSchema,
  CreateAutomationSchema,
  CreateProjectSchema,
  CreateTaskSchema,
} from "@sheberhana/shared";
import type { AutomationRole, CreateAutomation, Task } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { createAutomations, LOOP_REASON, poolActions } from "../src/core/automations.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { nowSecond } from "../src/core/time.ts";
import {
  countAutomationFires,
  getAutomation,
  insertAutomation,
  insertAutomationFire,
  listAutomations,
  updateAutomation,
} from "../src/db/automations.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents, listTasks } from "../src/db/tasks.ts";
import { listAttention } from "../src/overview/attention.ts";
import { createScheduler, msToNextMinute } from "../src/runner/scheduler.ts";

const T0 = "2026-11-29 10:00";
const tid = (name: string, area = "SERVER") => `SPR-3-${area}-${name}`;

function setup(start = new Date(2026, 10, 29, 10, 0, 30)) {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "" }), T0).id;
  const bus = new EventBus();
  const board = createBoard({ db, bus, now: () => T0 });
  const clock = { d: start };
  const calls: { role: string[]; split: string[] } = { role: [], split: [] };
  const fail = { role: null as string | null };
  const auto = createAutomations({
    db,
    bus,
    board,
    now: () => clock.d,
    actions: {
      startRole: (p: number, id: string, role: AutomationRole) => {
        if (fail.role) throw new Error(fail.role);
        calls.role.push(`${p}:${id}:${role}`);
        return `запущен auto-1 (${role})`;
      },
      leadSplit: async (p: number, id: string, text: string) => {
        calls.split.push(`${p}:${id}:${text}`);
        return "план №7 на утверждение";
      },
    },
  });
  const rule = (data: unknown, projectId = pid) => {
    const r: CreateAutomation = CreateAutomationSchema.parse(data);
    return insertAutomation(db, { project_id: projectId, when: r.when, then: r.then, time: "2026-11-29 09:00:00" });
  };
  const task = (id: string, extra: Record<string, unknown> = {}) => board.create(pid, CreateTaskSchema.parse({ id, title: id, ...extra }));
  const autoEvents = (id: string, ruleId: number) => listEvents(db, pid, id).filter((e) => e.who === `automation:${ruleId}`);
  const advance = (min: number) => {
    clock.d = new Date(clock.d.getTime() + min * 60_000);
  };
  return { db, pid, bus, board, auto, clock, calls, fail, rule, task, autoEvents, advance };
}

type S = ReturnType<typeof setup>;

function toReview(s: S, id: string): void {
  s.db.prepare("UPDATE tasks SET status = 'review', owner = 'dev-1', reviewer = '' WHERE project_id = ? AND id = ?").run(s.pid, id);
}

// ---------- task.status → start_role ----------

test("task.status → start_role: переход в статус запускает роль на задачу, с фильтром области; журнал от automation:<id>", async () => {
  const s = setup();
  const r = s.rule({ when: { kind: "task.status", status: "work", area: "SERVER" }, then: { kind: "start_role", role: "worker" } });
  s.task(tid("A"));
  s.task(tid("B", "WEB"));
  s.board.take(s.pid, tid("A"), "dev-1");
  s.board.take(s.pid, tid("B", "WEB"), "dev-2");
  await s.auto.idle();
  assert.deepEqual(s.calls.role, [`${s.pid}:${tid("A")}:worker`]);
  const ev = s.autoEvents(tid("A"), r.id);
  assert.equal(ev.length, 1);
  assert.match(ev[0]!.text, /автоматизация №\d+: запущен auto-1/);
  assert.equal(s.autoEvents(tid("B", "WEB"), r.id).length, 0, "другая область не подходит");
  const after = getAutomation(s.db, r.id)!;
  assert.equal(after.runs, 1);
  assert.equal(after.last_run, "2026-11-29 10:00:30");
  assert.equal(after.last_result, "запущен auto-1 (worker)");

  // та же задача без смены статуса (заметка, правка) — не переход
  s.advance(10);
  s.board.note(s.pid, tid("A"), "dev-1", "работаю");
  s.board.update(s.pid, tid("A"), { title: "новый заголовок" });
  await s.auto.idle();
  assert.equal(s.calls.role.length, 1);
});

test("task.status: выключенное правило и правило другого проекта не срабатывают; ошибка действия — в итоге и журнале", async () => {
  const s = setup();
  const other = insertProject(s.db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other", check: "" }), T0).id;
  const off = s.rule({ when: { kind: "task.status", status: "work" }, then: { kind: "start_role", role: "worker" } });
  updateAutomation(s.db, off.id, { enabled: false });
  s.rule({ when: { kind: "task.status", status: "work" }, then: { kind: "start_role", role: "worker" } }, other);
  s.task(tid("A"));
  s.board.take(s.pid, tid("A"), "dev-1");
  await s.auto.idle();
  assert.deepEqual(s.calls.role, []);

  const r = s.rule({ when: { kind: "task.status", status: "new" }, then: { kind: "start_role", role: "reviewer" } });
  s.fail.role = "в проекте проверка выключена";
  s.board.release(s.pid, tid("A"));
  await s.auto.idle();
  const a = getAutomation(s.db, r.id)!;
  assert.equal(a.last_result, "ошибка: в проекте проверка выключена");
  assert.equal(a.runs, 1, "попытка считается срабатыванием");
  assert.match(s.autoEvents(tid("A"), r.id)[0]!.text, /не удалось — в проекте проверка выключена/);
});

// ---------- task.merged → ready_task ----------

test("task.merged → ready_task: влита A — черновик B в new; журнал у обеих", async () => {
  const s = setup();
  s.task(tid("A"));
  s.task(tid("B"), { draft: true });
  const r = s.rule({ when: { kind: "task.merged", task_id: tid("A") }, then: { kind: "ready_task", task_id: tid("B") } });
  s.db.prepare("UPDATE tasks SET status = 'done' WHERE project_id = ? AND id = ?").run(s.pid, tid("A"));
  s.board.markMerged(s.pid, tid("A"), "abc123", "main");
  await s.auto.idle();
  assert.equal(getTask(s.db, s.pid, tid("B"))!.status, "new");
  assert.match(s.autoEvents(tid("A"), r.id)[0]!.text, /черновик SPR-3-SERVER-B переведён в new/);
  assert.match(s.autoEvents(tid("B"), r.id)[0]!.text, /черновик снят — влита SPR-3-SERVER-A/);
  assert.equal(getAutomation(s.db, r.id)!.runs, 1);
});

test("task.merged: другая задача не подходит; B уже не черновик — ничего не делает", async () => {
  const s = setup();
  s.task(tid("A"));
  s.task(tid("C"));
  s.task(tid("B"));
  const r = s.rule({ when: { kind: "task.merged", task_id: tid("A") }, then: { kind: "ready_task", task_id: tid("B") } });
  s.db.prepare("UPDATE tasks SET status = 'done' WHERE project_id = ?").run(s.pid);
  s.board.markMerged(s.pid, tid("C"), "c1", "main");
  await s.auto.idle();
  assert.equal(getAutomation(s.db, r.id)!.runs, 0);
  s.board.markMerged(s.pid, tid("A"), "a1", "main");
  await s.auto.idle();
  assert.match(getAutomation(s.db, r.id)!.last_result, /уже не черновик \(done\)/);
});

// ---------- task.returned → lead_split ----------

test("task.returned → lead_split: на втором возврате (по умолчанию) техлид предлагает разрезать задачу", async () => {
  const s = setup();
  const r = s.rule({ when: { kind: "task.returned" }, then: { kind: "lead_split", note: "смотри журнал" } });
  s.task(tid("A"));
  toReview(s, tid("A"));
  s.board.reject(s.pid, tid("A"), "rev-1", "нет тестов", 5);
  await s.auto.idle();
  assert.deepEqual(s.calls.split, [], "первый возврат — рано");
  s.advance(1);
  toReview(s, tid("A"));
  s.board.reject(s.pid, tid("A"), "rev-1", "всё ещё нет тестов", 5);
  await s.auto.idle();
  assert.equal(s.calls.split.length, 1);
  assert.match(s.calls.split[0]!, /SPR-3-SERVER-A «SPR-3-SERVER-A» вернулась 2-й раз/);
  assert.match(s.calls.split[0]!, /разрезать/);
  assert.match(s.calls.split[0]!, /Дополнительно: смотри журнал/);
  assert.match(s.autoEvents(tid("A"), r.id)[0]!.text, /план №7 на утверждение/);
  // третий возврат — не второй
  s.advance(10);
  toReview(s, tid("A"));
  s.board.reject(s.pid, tid("A"), "rev-1", "и снова", 5);
  await s.auto.idle();
  assert.equal(s.calls.split.length, 1);
});

test("task.returned: возврат владельцем тоже считается; N задаётся и фильтр области", async () => {
  const s = setup();
  s.rule({ when: { kind: "task.returned", times: 1, area: "SERVER" }, then: { kind: "lead_split" } });
  s.task(tid("A"));
  s.task(tid("W", "WEB"));
  for (const id of [tid("A"), tid("W", "WEB")]) {
    s.db.prepare("UPDATE tasks SET status = 'done' WHERE project_id = ? AND id = ?").run(s.pid, id);
    s.board.returnByOwner(s.pid, id, { text: "переделать", comments: [] });
  }
  await s.auto.idle();
  assert.equal(s.calls.split.length, 1);
  assert.match(s.calls.split[0]!, /SPR-3-SERVER-A/);
});

// ---------- cron → create_task ----------

test("cron → create_task: подходящая минута заводит задачу по шаблону, неподходящая — нет, повтор в ту же минуту — нет", () => {
  const s = setup(new Date(2026, 10, 30, 2, 59, 10)); // понедельник
  s.task(tid("OLD"));
  const r = s.rule({
    when: { kind: "cron", expr: "0 3 * * 1,3,5" },
    then: { kind: "create_task", title: "Ночная уборка", body: "## Цель\n\nубрать", scope: ["docs/"], area: "OPS", name: "CLEANUP", priority: "P3", draft: false },
  });
  s.auto.tick();
  assert.equal(listTasks(s.db, s.pid).length, 1);
  s.clock.d = new Date(2026, 10, 30, 3, 0, 5);
  s.auto.tick();
  s.auto.tick();
  const created = listTasks(s.db, s.pid).filter((t) => t.id !== tid("OLD"));
  assert.equal(created.length, 1);
  const t = created[0]!;
  assert.equal(t.id, "SPR-3-OPS-CLEANUP_202611300300");
  assert.equal(t.title, "Ночная уборка");
  assert.equal(t.priority, "P3");
  assert.deepEqual(t.scope, ["docs/"]);
  assert.equal(t.status, "new");
  const a = getAutomation(s.db, r.id)!;
  assert.equal(a.runs, 1);
  assert.equal(a.last_result, "создана задача SPR-3-OPS-CLEANUP_202611300300");
  assert.equal(s.autoEvents(t.id, r.id).length, 1);
  // вторник — не тот день
  s.clock.d = new Date(2026, 11, 1, 3, 0, 5);
  s.auto.tick();
  assert.equal(getAutomation(s.db, r.id)!.runs, 1);
});

test("cron: пропущенные запуски (сервис был выключен) не догоняются — только запись «пропущено»", () => {
  const s = setup(new Date(2026, 10, 29, 10, 0, 1));
  const r = s.rule({ when: { kind: "cron", expr: "*/15 * * * *" }, then: { kind: "create_task", title: "Пульс", draft: true } });
  s.auto.tick();
  assert.equal(getAutomation(s.db, r.id)!.runs, 1);
  // сервис лежал с 10:01 до 12:00: пропущены 10:15 … 11:45 — семь запусков
  s.clock.d = new Date(2026, 10, 29, 12, 0, 1);
  s.auto.tick();
  const a = getAutomation(s.db, r.id)!;
  assert.equal(a.runs, 2, "срабатывает только текущая минута");
  assert.equal(listTasks(s.db, s.pid).length, 2);
  assert.ok(listTasks(s.db, s.pid).every((t) => t.status === "draft"));
  assert.equal(
    a.last_result,
    "создана задача SPR-1-ALL-CRON_202611291200; пропущено (сервис был выключен): 7 — 2026-11-29 10:15 … 2026-11-29 11:45",
  );
  // пропуск без текущего запуска
  s.clock.d = new Date(2026, 10, 29, 12, 40, 1);
  s.auto.tick();
  const b = getAutomation(s.db, r.id)!;
  assert.equal(b.runs, 2);
  assert.equal(b.last_result, "пропущено (сервис был выключен): 2 — 2026-11-29 12:15 … 2026-11-29 12:30");
});

test("cron: новое правило без прошлой проверки ничего не считает пропущенным; выключенное не проверяется", () => {
  const s = setup(new Date(2026, 10, 29, 10, 7, 0));
  const r = s.rule({ when: { kind: "cron", expr: "*/15 * * * *" }, then: { kind: "create_task", title: "Пульс" } });
  s.auto.tick();
  assert.equal(getAutomation(s.db, r.id)!.last_result, "");
  updateAutomation(s.db, r.id, { enabled: false });
  s.clock.d = new Date(2026, 10, 29, 10, 15, 0);
  s.auto.tick();
  assert.equal(getAutomation(s.db, r.id)!.runs, 0);
});

// ---------- петли ----------

test("петли: одно правило на одну задачу — не чаще раза в 5 минут", async () => {
  const s = setup();
  const r = s.rule({ when: { kind: "task.status", status: "work" }, then: { kind: "start_role", role: "worker" } });
  s.task(tid("A"));
  s.board.take(s.pid, tid("A"), "dev-1");
  s.board.release(s.pid, tid("A"));
  s.advance(4);
  s.board.take(s.pid, tid("A"), "dev-1");
  await s.auto.idle();
  assert.equal(s.calls.role.length, 1);
  assert.match(getAutomation(s.db, r.id)!.last_result, /пропущено: на SPR-3-SERVER-A уже срабатывало за последние 5 минут/);
  s.board.release(s.pid, tid("A"));
  s.advance(2);
  s.board.take(s.pid, tid("A"), "dev-1");
  await s.auto.idle();
  assert.equal(s.calls.role.length, 2, "через 6 минут — снова можно");
});

test("петли: 20 срабатываний за час выключают правило с пунктом в «Ждёт меня»; включение снимает пункт", async () => {
  const s = setup();
  const r = s.rule({ when: { kind: "task.status", status: "work" }, then: { kind: "start_role", role: "worker" } });
  for (let i = 0; i < AUTOMATION_HOURLY_MAX + 2; i++) s.task(tid(`T${i}`));
  for (let i = 0; i < AUTOMATION_HOURLY_MAX + 2; i++) {
    s.board.take(s.pid, tid(`T${i}`), "dev-1");
    s.advance(1);
  }
  await s.auto.idle();
  assert.equal(s.calls.role.length, AUTOMATION_HOURLY_MAX);
  const a = getAutomation(s.db, r.id)!;
  assert.equal(a.enabled, false);
  assert.equal(a.disabled_reason, LOOP_REASON);
  assert.equal(a.runs, AUTOMATION_HOURLY_MAX);
  assert.match(s.autoEvents(tid(`T${AUTOMATION_HOURLY_MAX - 1}`), r.id).at(-1)!.text, /похоже на петлю/);

  const items = listAttention(s.db, { runners: [] }).items.filter((it) => it.who === `automation:${r.id}`);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.kind, "budget_stop");
  assert.match(items[0]!.text, /автоматизация №\d+ выключена: сработало 20 раз за час/);

  // выключенное владельцем — без причины, пункта нет
  updateAutomation(s.db, r.id, { disabled_reason: "" });
  assert.equal(listAttention(s.db, { runners: [] }).items.filter((it) => it.who === `automation:${r.id}`).length, 0);
});

test("петли: срабатывания старше часа не считаются", async () => {
  const s = setup();
  const r = s.rule({ when: { kind: "task.status", status: "work" }, then: { kind: "start_role", role: "worker" } });
  for (let i = 0; i < AUTOMATION_HOURLY_MAX * 2; i++) s.task(tid(`T${i}`));
  for (let i = 0; i < AUTOMATION_HOURLY_MAX * 2; i++) {
    s.board.take(s.pid, tid(`T${i}`), "dev-1");
    s.advance(4); // 15 в час
  }
  await s.auto.idle();
  assert.equal(getAutomation(s.db, r.id)!.enabled, true);
  assert.equal(s.calls.role.length, AUTOMATION_HOURLY_MAX * 2);
});

test("цепочка: создание по cron → статус new → запуск роли", async () => {
  const s = setup(new Date(2026, 10, 29, 10, 0, 0));
  s.rule({ when: { kind: "cron", expr: "0 * * * *" }, then: { kind: "create_task", title: "Пульс", area: "OPS", draft: false } });
  s.rule({ when: { kind: "task.status", status: "new", area: "OPS" }, then: { kind: "start_role", role: "worker" } });
  s.auto.tick();
  await s.auto.idle();
  assert.deepEqual(s.calls.role, [`${s.pid}:SPR-1-OPS-CRON_202611291000:worker`]);
});

test("dispose: после отписки шина не запускает правила", async () => {
  const s = setup();
  s.rule({ when: { kind: "task.status", status: "work" }, then: { kind: "start_role", role: "worker" } });
  s.auto.dispose();
  s.task(tid("A"));
  s.board.take(s.pid, tid("A"), "dev-1");
  await s.auto.idle();
  assert.deepEqual(s.calls.role, []);
});

// ---------- база ----------

test("база: правило читается как было записано, удаление проекта удаляет правила", () => {
  const s = setup();
  const r = s.rule({ when: { kind: "cron", expr: "*/15 * * * *" }, then: { kind: "create_task", title: "x", scope: ["a"] } });
  const back = getAutomation(s.db, r.id)!;
  assert.deepEqual(back.when, { kind: "cron", expr: "*/15 * * * *" });
  assert.deepEqual(back.then, { kind: "create_task", title: "x", scope: ["a"], area: "ALL", name: "CRON", priority: "P2", draft: true });
  assert.equal(back.enabled, true);
  assert.equal(back.last_run, null);
  s.db.prepare("DELETE FROM projects WHERE id = ?").run(s.pid);
  assert.deepEqual(listAutomations(s.db), []);
});

// ---------- расписание ----------

test("расписание: до следующей минуты +1 с; runNow зовёт тик с подменённым временем; ошибка тика не роняет", async () => {
  assert.equal(msToNextMinute(new Date(2026, 10, 29, 10, 0, 0, 0)), 61_000);
  assert.equal(msToNextMinute(new Date(2026, 10, 29, 10, 0, 59, 500)), 1_500);
  const seen: Date[] = [];
  const errors: unknown[] = [];
  const at = new Date(2026, 10, 29, 3, 0, 0);
  let boom = false;
  const sch = createScheduler({
    now: () => at,
    tick: (d) => {
      if (boom) throw new Error("база закрыта");
      seen.push(d);
    },
    onError: (e) => errors.push(e),
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(seen.length, 1, "первая проверка — сразу после старта");
  sch.runNow();
  boom = true;
  sch.runNow();
  sch.stop();
  await new Promise((r) => setImmediate(r));
  assert.equal(seen.length, 2);
  assert.equal(seen[0], at);
  assert.equal(errors.length, 1);
});

test("расписание: таймер перевооружается после каждого тика; после stop тики прекращаются", () => {
  const armed: { fn: () => void; ms: number }[] = [];
  const cleared: unknown[] = [];
  const seen: Date[] = [];
  const clock = { d: new Date(2026, 10, 29, 3, 0, 20) };
  const sch = createScheduler({
    now: () => clock.d,
    tick: (d) => seen.push(d),
    timers: {
      set: (fn, ms) => {
        armed.push({ fn, ms });
        return armed.length;
      },
      clear: (h) => cleared.push(h),
    },
  });
  assert.equal(armed.length, 1);
  assert.equal(armed[0]!.ms, 41_000, "до 03:01:01");
  for (let i = 1; i <= 3; i++) {
    clock.d = new Date(2026, 10, 29, 3, i, 1);
    armed.at(-1)!.fn();
    assert.equal(seen.length, i);
    assert.equal(armed.length, i + 1, "после тика — новый таймер");
    assert.equal(armed.at(-1)!.ms, 60_000);
  }
  sch.stop();
  assert.deepEqual(cleared, [4]);
  // таймер, уже сработавший в момент остановки, не тикает и не перевооружается
  armed.at(-1)!.fn();
  assert.equal(seen.length, 3);
  assert.equal(armed.length, 4);
});

test("засев статусов: задача, стоявшая в статусе до старта, не срабатывает на заметку и правку — только на настоящий переход", async () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "" }), T0).id;
  const bus = new EventBus();
  const board = createBoard({ db, bus, now: () => T0 });
  board.create(pid, CreateTaskSchema.parse({ id: tid("A"), title: "A" }));
  board.take(pid, tid("A"), "dev-1");
  // «рестарт»: движок поднимается, когда задача уже в work
  const calls: string[] = [];
  const clock = { d: new Date(2026, 10, 29, 10, 0, 0) };
  const auto = createAutomations({
    db,
    bus,
    board,
    now: () => clock.d,
    actions: { startRole: (_p, id) => (calls.push(id), "ok"), leadSplit: () => "ok" },
  });
  insertAutomation(db, { project_id: pid, when: { kind: "task.status", status: "work" }, then: { kind: "start_role", role: "worker" }, time: "2026-11-29 09:00:00" });
  board.note(pid, tid("A"), "dev-1", "работаю");
  board.update(pid, tid("A"), { title: "новый" });
  await auto.idle();
  assert.deepEqual(calls, [], "без засева заметка выглядела бы переходом");
  board.release(pid, tid("A"));
  board.take(pid, tid("A"), "dev-1");
  await auto.idle();
  assert.deepEqual(calls, [tid("A")]);
  auto.dispose();
});

test("действия сервиса (poolActions): worker берёт задачу в new, reviewer — на проверке, проверка выключена и нет планировщика — ошибка", async () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "" }), T0).id;
  const started: { pid: number; prefix?: string; only: (t: Task) => boolean }[] = [];
  const pool = {
    startOnly: (p: number, req: { only: (t: Task) => boolean; prefix?: string }) => {
      started.push({ pid: p, only: req.only, ...(req.prefix !== undefined ? { prefix: req.prefix } : {}) });
      return { name: `auto-${started.length}` };
    },
  };
  const texts: string[] = [];
  const planner = { startQuickTask: async (_p: number, d: { text: string }) => (texts.push(d.text), { id: 42 }) };
  const t = (id: string, status: string) => ({ id, status }) as Task;

  const withPlanner = poolActions({ db, pool, planner });
  assert.equal(await withPlanner.startRole(pid, "SPR-1-SERVER-A", "worker"), "запущен исполнитель auto-1");
  const w = started[0]!;
  assert.equal(w.pid, pid);
  assert.equal(w.prefix, "auto");
  assert.equal(w.only(t("SPR-1-SERVER-A", "new")), true);
  assert.equal(w.only(t("SPR-1-SERVER-A", "review")), false, "worker не берёт задачу на проверке");
  assert.equal(w.only(t("SPR-1-SERVER-B", "new")), false, "только эта задача");

  db.prepare("UPDATE projects SET review = 1 WHERE id = ?").run(pid);
  assert.equal(await withPlanner.startRole(pid, "SPR-1-SERVER-A", "reviewer"), "запущен проверяющий auto-2");
  const r = started[1]!;
  assert.equal(r.only(t("SPR-1-SERVER-A", "review")), true);
  assert.equal(r.only(t("SPR-1-SERVER-A", "new")), false);

  db.prepare("UPDATE projects SET review = 0 WHERE id = ?").run(pid);
  assert.throws(() => withPlanner.startRole(pid, "SPR-1-SERVER-A", "reviewer"), /проверка выключена/);
  assert.throws(() => withPlanner.startRole(999, "SPR-1-SERVER-A", "worker"), /проекта 999 нет/);
  assert.equal(started.length, 2, "при ошибке пул не трогается");

  assert.equal(await withPlanner.leadSplit(pid, "SPR-1-SERVER-A", "разрежь"), "техлид готовит план №42 на утверждение");
  assert.deepEqual(texts, ["разрежь"]);
  await assert.rejects(Promise.resolve(poolActions({ db, pool }).leadSplit(pid, "SPR-1-SERVER-A", "x")), /планирование не настроено/);
});

test("ошибка записи итога асинхронного действия не отклоняет промис (нет unhandled rejection), idle() завершается", async () => {
  const s = setup();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const auto = createAutomations({
    db: s.db,
    bus: s.bus,
    board: s.board,
    now: () => s.clock.d,
    actions: { startRole: () => "ok", leadSplit: async () => (await gate, "план") },
  });
  s.auto.dispose();
  s.rule({ when: { kind: "task.returned", times: 1 }, then: { kind: "lead_split" } });
  s.task(tid("A"));
  toReview(s, tid("A"));
  s.board.reject(s.pid, tid("A"), "rev-1", "нет", 5);
  // база «сломалась», пока техлид думал
  s.db.exec("DROP TABLE automation_fires; DROP TABLE automations");
  const errors: unknown[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void errors.push(a);
  try {
    release();
    await auto.idle();
  } finally {
    console.error = orig;
  }
  assert.ok(errors.some((e) => /не удалось записать итог/.test(String(e))));
  auto.dispose();
});

test("cron: по умолчанию задача — черновик; два правила с одним шаблоном в одну минуту не конфликтуют по ID", () => {
  const s = setup(new Date(2026, 10, 29, 10, 0, 1));
  const a = s.rule({ when: { kind: "cron", expr: "0 * * * *" }, then: { kind: "create_task", title: "Пульс 1" } });
  const b = s.rule({ when: { kind: "cron", expr: "0 * * * *" }, then: { kind: "create_task", title: "Пульс 2" } });
  s.auto.tick();
  const created = listTasks(s.db, s.pid);
  assert.deepEqual(created.map((t) => t.id).sort(), ["SPR-1-ALL-CRON_202611291000", `SPR-1-ALL-CRON_202611291000_${b.id}`]);
  assert.ok(created.every((t) => t.status === "draft"), "без draft: false — черновик");
  assert.equal(getAutomation(s.db, a.id)!.runs, 1);
  assert.equal(getAutomation(s.db, b.id)!.runs, 1);
  assert.doesNotMatch(getAutomation(s.db, b.id)!.last_result, /ошибка/);
});

// ---------- API ----------

const TOKEN = "t";
const auth = { authorization: `Bearer ${TOKEN}` };

function api() {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const app = buildApp({ db, bus, token: TOKEN, version: "test", afterClose: () => db.close() });
  // доска на той же шине: события доходят до автоматизаций сервиса
  const board = createBoard({ db, bus });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "" }), T0).id;
  const other = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other", check: "" }), T0).id;
  const req = async (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, headers: auth, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  return { db, app, board, pid, other, req };
}

test("API: CRUD /api/projects/:pid/automations", async () => {
  const { app, pid, other, req } = api();
  try {
    assert.deepEqual((await req("GET", `/api/projects/${pid}/automations`)).body, []);
    const c = await req("POST", `/api/projects/${pid}/automations`, {
      when: { kind: "task.returned" },
      then: { kind: "lead_split" },
    });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const a = AutomationSchema.parse(c.body);
    assert.deepEqual(a.when, { kind: "task.returned", times: 2 });
    assert.equal(a.enabled, true);
    assert.equal(a.runs, 0);

    const bad = await req("POST", `/api/projects/${pid}/automations`, { when: { kind: "cron", expr: "* * *" }, then: { kind: "create_task", title: "x" } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.message, /cron: нужно 5 полей/);
    const pair = await req("POST", `/api/projects/${pid}/automations`, { when: { kind: "cron", expr: "* * * * *" }, then: { kind: "lead_split" } });
    assert.equal(pair.status, 400);
    assert.match(pair.body.message, /create_task/);
    assert.equal((await req("POST", `/api/projects/999/automations`, { when: { kind: "task.returned" }, then: { kind: "lead_split" } })).status, 404);

    assert.equal((await req("GET", `/api/projects/${pid}/automations/${a.id}`)).status, 200);
    assert.equal((await req("GET", `/api/projects/${other}/automations/${a.id}`)).status, 404, "чужой проект");

    const p1 = await req("PATCH", `/api/projects/${pid}/automations/${a.id}`, { enabled: false, when: { kind: "task.returned", times: 3 } });
    assert.equal(p1.status, 200, JSON.stringify(p1.body));
    assert.equal(p1.body.enabled, false);
    assert.equal(p1.body.when.times, 3);
    const p2 = await req("PATCH", `/api/projects/${pid}/automations/${a.id}`, { then: { kind: "start_role", role: "worker" } });
    assert.equal(p2.status, 400, "пара проверяется по итоговому правилу");

    assert.equal((await req("DELETE", `/api/projects/${pid}/automations/${a.id}`)).status, 204);
    assert.equal((await req("GET", `/api/projects/${pid}/automations/${a.id}`)).status, 404);
    assert.equal((await req("DELETE", `/api/projects/${pid}/automations/${a.id}`)).status, 404);
  } finally {
    await app.close();
  }
});

test("API: включение правила, выключенного петлёй, снимает причину; сервис сам исполняет правила (влита → черновик в new)", async () => {
  const { db, app, board, pid, req } = api();
  try {
    board.create(pid, CreateTaskSchema.parse({ id: tid("A"), title: "A" }));
    board.create(pid, CreateTaskSchema.parse({ id: tid("B"), title: "B", draft: true }));
    const c = await req("POST", `/api/projects/${pid}/automations`, {
      when: { kind: "task.merged", task_id: tid("A") },
      then: { kind: "ready_task", task_id: tid("B") },
    });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    db.prepare("UPDATE tasks SET status = 'done' WHERE project_id = ? AND id = ?").run(pid, tid("A"));
    board.markMerged(pid, tid("A"), "abc", "main");
    assert.equal(getTask(db, pid, tid("B"))!.status, "new");
    assert.equal((await req("GET", `/api/projects/${pid}/automations/${c.body.id}`)).body.runs, 1);

    // петля: 20 срабатываний за час записаны, правило выключено
    for (let i = 0; i < AUTOMATION_HOURLY_MAX; i++) insertAutomationFire(db, c.body.id, `SPR-3-SERVER-X${i}`, nowSecond());
    updateAutomation(db, c.body.id, { enabled: false, disabled_reason: LOOP_REASON });
    const back = await req("PATCH", `/api/projects/${pid}/automations/${c.body.id}`, { enabled: true });
    assert.equal(back.body.enabled, true);
    assert.equal(back.body.disabled_reason, "");
    assert.equal(countAutomationFires(db, c.body.id, "2000-01-01 00:00:00"), 0, "включение начинает счёт за час заново");

    // следующее срабатывание не выключает правило снова
    board.create(pid, CreateTaskSchema.parse({ id: tid("C"), title: "C" }));
    board.create(pid, CreateTaskSchema.parse({ id: tid("D"), title: "D", draft: true }));
    await req("PATCH", `/api/projects/${pid}/automations/${c.body.id}`, {
      when: { kind: "task.merged", task_id: tid("C") },
      then: { kind: "ready_task", task_id: tid("D") },
    });
    db.prepare("UPDATE tasks SET status = 'done' WHERE project_id = ? AND id = ?").run(pid, tid("C"));
    board.markMerged(pid, tid("C"), "def", "main");
    assert.equal(getTask(db, pid, tid("D"))!.status, "new");
    assert.equal(getAutomation(db, c.body.id)!.enabled, true);
  } finally {
    await app.close();
  }
});

// ---------- возврат 2: устойчивость к ошибкам базы и связка в buildApp ----------

/** Сбой базы при записи срабатывания правила ruleId: fire бросает синхронно. */
function breakFires(db: S["db"], ruleId: number): void {
  db.exec(
    `CREATE TRIGGER break_fires BEFORE INSERT ON automation_fires WHEN NEW.automation_id = ${ruleId}
     BEGIN SELECT RAISE(ABORT, 'сбой базы'); END`,
  );
}

/** Выполнить f, собирая console.error вместо вывода. */
function quiet<T>(f: () => T): { out: T; errors: string[] } {
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
  try {
    return { out: f(), errors };
  } finally {
    console.error = orig;
  }
}

test("cron: синхронная ошибка fire в одном правиле не обрывает тик — остальные правила срабатывают, ошибка в итоге", () => {
  const s = setup(new Date(2026, 10, 29, 10, 0, 1));
  const bad = s.rule({ when: { kind: "cron", expr: "* * * * *" }, then: { kind: "create_task", title: "Первое", name: "FIRST" } });
  const good = s.rule({ when: { kind: "cron", expr: "* * * * *" }, then: { kind: "create_task", title: "Второе", name: "SECOND" } });
  breakFires(s.db, bad.id);
  const { errors } = quiet(() => s.auto.tick());
  assert.deepEqual(listTasks(s.db, s.pid).map((t) => t.title), ["Второе"]);
  assert.equal(getAutomation(s.db, good.id)!.runs, 1);
  assert.match(getAutomation(s.db, bad.id)!.last_result, /^ошибка: .*сбой базы/);
  assert.equal(errors.length, 1);
});

test("шина: синхронная ошибка fire в одном правиле не мешает другим правилам того же события", async () => {
  const s = setup();
  const bad = s.rule({ when: { kind: "task.status", status: "work" }, then: { kind: "start_role", role: "worker" } });
  const good = s.rule({ when: { kind: "task.status", status: "work" }, then: { kind: "start_role", role: "reviewer" } });
  breakFires(s.db, bad.id);
  s.task(tid("A"));
  quiet(() => s.board.take(s.pid, tid("A"), "dev-1"));
  await s.auto.idle();
  assert.deepEqual(s.calls.role, [`${s.pid}:${tid("A")}:reviewer`]);
  assert.equal(getAutomation(s.db, good.id)!.runs, 1);
  assert.match(getAutomation(s.db, bad.id)!.last_result, /^ошибка: .*сбой базы/);
});

test("база: битая строка правила не ломает список — остальные правила читаются и cron работает", () => {
  const s = setup(new Date(2026, 10, 29, 10, 0, 1));
  const broken = s.rule({ when: { kind: "cron", expr: "* * * * *" }, then: { kind: "create_task", title: "Битое", name: "BROKEN" } });
  const ok = s.rule({ when: { kind: "cron", expr: "* * * * *" }, then: { kind: "create_task", title: "Целое", name: "OK" } });
  s.db.prepare("UPDATE automations SET when_json = '{не json' WHERE id = ?").run(broken.id);
  const { out: ids, errors } = quiet(() => {
    const list = listAutomations(s.db).map((a) => a.id);
    s.auto.tick();
    return list;
  });
  assert.deepEqual(ids, [ok.id]);
  assert.deepEqual(listTasks(s.db, s.pid).map((t) => t.title), ["Целое"]);
  assert.ok(errors.some((m) => m.includes(`автоматизация №${broken.id}: правило не читается`)), errors.join("\n"));
  assert.equal(errors.length, 1, "повторное чтение не повторяет ошибку в журнале");
});

test("API: повреждённое правило можно удалить только из его проекта", async () => {
  const { db, app, pid, other, req } = api();
  try {
    const created = await req("POST", `/api/projects/${pid}/automations`, {
      when: { kind: "task.returned" }, then: { kind: "lead_split" },
    });
    const id = created.body.id;
    db.prepare("UPDATE automations SET when_json = '{broken' WHERE id = ?").run(id);
    assert.equal((await req("DELETE", `/api/projects/${other}/automations/${id}`)).status, 404);
    assert.equal((await req("DELETE", `/api/projects/${pid}/automations/${id}`)).status, 204);
    assert.equal((await req("DELETE", `/api/projects/${pid}/automations/${id}`)).status, 404);
  } finally {
    await app.close();
  }
});

test("cron: перевод часов назад не блокирует следующие минуты", () => {
  const s = setup();
  const r = s.rule({ when: { kind: "cron", expr: "* * * * *" }, then: { kind: "create_task", title: "Часы" } });
  s.auto.tick();
  s.advance(-30);
  s.auto.tick();
  s.auto.tick();
  assert.equal(getAutomation(s.db, r.id)!.runs, 2);
  s.advance(1);
  s.auto.tick();
  assert.equal(getAutomation(s.db, r.id)!.runs, 3);
  assert.doesNotMatch(getAutomation(s.db, r.id)!.last_result, /пропущено/);
});

test("расписание: runNow после stop не вызывает тик", () => {
  let ticks = 0;
  const scheduler = createScheduler({ tick: () => { ticks++; } });
  scheduler.runNow();
  scheduler.stop();
  scheduler.runNow();
  assert.equal(ticks, 1);
});

test("ready_task: черновика нет в проекте — ошибка в итоге; возврат удалённой задачи — ничего", async () => {
  const s = setup();
  const r = s.rule({ when: { kind: "task.merged", task_id: tid("A") }, then: { kind: "ready_task", task_id: tid("GONE") } });
  s.task(tid("A"));
  s.db.prepare("UPDATE tasks SET status = 'done' WHERE project_id = ? AND id = ?").run(s.pid, tid("A"));
  s.board.markMerged(s.pid, tid("A"), "abc", "main");
  assert.equal(getAutomation(s.db, r.id)!.last_result, `ошибка: черновика ${tid("GONE")} нет в проекте`);

  const split = s.rule({ when: { kind: "task.returned", times: 1 }, then: { kind: "lead_split" } });
  s.bus.emit({ type: "task.event", project_id: s.pid, task_id: tid("NOPE"), event: { kind: "reject" } } as never);
  await s.auto.idle();
  assert.equal(s.calls.split.length, 0);
  assert.equal(getAutomation(s.db, split.id)!.runs, 0);
});

test("cron: пропуски считаются не дальше недели назад", () => {
  const s = setup(new Date(2026, 10, 1, 10, 0, 1));
  const r = s.rule({ when: { kind: "cron", expr: "0 3 * * *" }, then: { kind: "create_task", title: "Ночь" } });
  s.auto.tick();
  // сервис лежал месяц: в счёт идут только последние 7 ночей
  s.clock.d = new Date(2026, 11, 1, 10, 0, 1);
  s.auto.tick();
  assert.equal(getAutomation(s.db, r.id)!.last_result, "пропущено (сервис был выключен): 7 — 2026-11-25 03:00 … 2026-12-01 03:00");
});

test("«Ждёт меня»: правило, выключенное петлёй, в архивном проекте не показывается", () => {
  const s = setup();
  const r = s.rule({ when: { kind: "task.returned" }, then: { kind: "lead_split" } });
  updateAutomation(s.db, r.id, { enabled: false, disabled_reason: LOOP_REASON });
  const mine = () => listAttention(s.db, { runners: [] }).items.filter((it) => it.who === `automation:${r.id}`);
  assert.equal(mine().length, 1);
  s.db.prepare("UPDATE projects SET archived = 1 WHERE id = ?").run(s.pid);
  assert.equal(mine().length, 0);
});

test("buildApp: правила исполняются настоящими действиями сервиса — пул и планировщик", async () => {
  const { db, app, board, pid, req } = api();
  try {
    db.prepare("UPDATE projects SET path = '/nonexistent/sheberhana-automations-test' WHERE id = ?").run(pid);
    // проверяющий при выключенной проверке — ошибка poolActions, а не заглушки
    const rev = await req("POST", `/api/projects/${pid}/automations`, {
      when: { kind: "task.status", status: "new" },
      then: { kind: "start_role", role: "reviewer" },
    });
    assert.equal(rev.status, 201, JSON.stringify(rev.body));
    // разрез без папки планов — «планирование не настроено»
    const split = await req("POST", `/api/projects/${pid}/automations`, { when: { kind: "task.returned", times: 1 }, then: { kind: "lead_split" } });
    assert.equal(split.status, 201, JSON.stringify(split.body));

    board.create(pid, CreateTaskSchema.parse({ id: tid("A"), title: "A", draft: true }));
    board.ready(pid, [tid("A")]);
    assert.equal(
      (await req("GET", `/api/projects/${pid}/automations/${rev.body.id}`)).body.last_result,
      "ошибка: в проекте проверка выключена — проверяющему нечего делать",
    );
    await req("DELETE", `/api/projects/${pid}/automations/${rev.body.id}`);

    db.prepare("UPDATE tasks SET status = 'review', owner = 'dev-1', reviewer = '' WHERE project_id = ? AND id = ?").run(pid, tid("A"));
    board.reject(pid, tid("A"), "rev-1", "не то", 5);
    await new Promise((r) => setImmediate(r));
    assert.equal((await req("GET", `/api/projects/${pid}/automations/${split.body.id}`)).body.last_result, "ошибка: планирование не настроено");

    // исполнитель — настоящим пулом: имя с префиксом auto
    const work = await req("POST", `/api/projects/${pid}/automations`, {
      when: { kind: "task.status", status: "new" },
      then: { kind: "start_role", role: "worker" },
    });
    board.create(pid, CreateTaskSchema.parse({ id: tid("B"), title: "B", draft: true }));
    board.ready(pid, [tid("B")]);
    assert.match((await req("GET", `/api/projects/${pid}/automations/${work.body.id}`)).body.last_result, /^запущен исполнитель auto-\d+$/);
  } finally {
    await app.close();
  }
});
