import type { JevAnswer, JevClient } from "../src/routing/jev.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CreateProjectSchema,
  DEFAULT_ENGINE_LIMIT,
  DEFAULT_NOTIFICATION_SETTINGS,
  ServerEventSchema,
} from "@sheberhana/shared";
import type { Notification, NotificationChannels, Orchestra, Plan, Run, ServerEvent, TaskEventKind } from "@sheberhana/shared";
import { EventBus } from "../src/core/bus.ts";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { listNotifications, setNotificationSettings } from "../src/db/notifications.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { setEngineLimits } from "../src/db/quota.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { insertTask } from "../src/db/tasks.ts";
import { createChannelRegistry } from "../src/notify/channels.ts";
import { createNotifier, isQuietHours } from "../src/notify/notifier.ts";

function setup(opts?: { now?: () => Date; autoMerge?: boolean; budgetUsd?: number; jev?: JevClient }) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const project = insertProject(
    db,
    CreateProjectSchema.parse({
      name: "demo",
      path: "/tmp/sheber-notify-demo",
      auto_merge: opts?.autoMerge ?? false,
      ...(opts?.budgetUsd !== undefined ? { default_budget_usd: opts.budgetUsd } : {}),
    }),
    "2026-11-28 00:00",
  );
  const channels = createChannelRegistry();
  const received: { notification: Notification; channels: NotificationChannels }[] = [];
  channels.register({
    name: "test-sink",
    send(notification, ch) {
      received.push({ notification, channels: ch });
    },
  });
  const socketEvents: Extract<ServerEvent, { type: "notification" }>[] = [];
  bus.on((e) => {
    if (e.type === "notification") socketEvents.push(ServerEventSchema.parse(e) as Extract<ServerEvent, { type: "notification" }>);
  });
  const notifier = createNotifier({ db, bus, channels, ...(opts?.now ? { now: opts.now } : {}), ...(opts?.jev ? { jev: opts.jev } : {}) });
  return { db, bus, project, channels, received, socketEvents, notifier };
}

function addTaskRow(db: ReturnType<typeof openDb>, projectId: number, id = "SPR-32-SERVER-ONE", status: "new" | "work" | "done" | "hold" | "review" = "work", merged?: string) {
  insertTask(
    db,
    {
      id,
      project_id: projectId,
      title: "Задача теста",
      sprint: 32,
      area: "SERVER",
      priority: "P1",
      status,
      branch: `task/${id}`,
      scope: ["a.ts"],
      depends_on: [],
      check: "",
      cost: 0,
      tokens: 0,
      returns: 0,
      ...(merged ? { merged } : {}),
      created: "2026-11-28 09:00",
      updated: "2026-11-28 09:00",
    },
    "## Цель\nТест",
  );
}

let eventSeq = 1;
function taskEvent(
  projectId: number,
  taskId: string,
  kind: TaskEventKind,
  text: string,
  who = "dev-1",
): ServerEvent {
  return {
    type: "task.event",
    project_id: projectId,
    task_id: taskId,
    event: { id: eventSeq++, task_id: taskId, time: "2026-11-28 10:00", who, text, kind },
  };
}

test("каждый из 7 видов уведомлений создаётся от своего события на поддельной шине", () => {
  const fixedNow = new Date(2026, 10, 28, 12, 0, 0);
  const { db, bus, project, socketEvents, notifier } = setup({ now: () => fixedNow });
  try {
    const pid = project.id;
    const tid = "SPR-32-SERVER-ONE";
    addTaskRow(db, pid, tid, "work");

    // 1. hold_question (пауза агента с вопросом); hold_owner — не вопрос агента
    bus.emit(taskEvent(pid, tid, "hold_owner", "HOLD: владелец поставил сам", "lead"));
    assert.equal(listNotifications(db).items.length, 0);
    bus.emit(taskEvent(pid, tid, "hold", "HOLD: какой формат даты нужен?", "dev-1"));

    // 2. failed (упала проверка)
    bus.emit(taskEvent(pid, tid, "check_failed", "закрытие отклонено: проверка из поля check не прошла", "sheber"));

    // 3. ready_to_accept (готово при выключенном auto_merge)
    bus.emit(taskEvent(pid, tid, "done", "готово, проверка check прошла", "dev-1"));

    // 4. merged
    bus.emit(taskEvent(pid, tid, "merged", "влита в main (коммит abc123)", "sheber"));

    // 5. quota_warn (движок >= 80%)
    setEngineLimits(db, { engines: { claude: { ...DEFAULT_ENGINE_LIMIT, window_hours: 5, window_tokens: 1000 } } });
    const started = nowSecond(new Date(fixedNow.getTime() - 600_000));
    const run = insertRun(db, { project_id: pid, task_id: tid, agent: "dev-1", role: "worker", engine: "claude", started });
    const finished = finishRun(db, run.id, { finished: nowSecond(fixedNow), status: "ok", exit_code: 0, seconds: 10 });
    const usage = {
      run_id: run.id,
      status: "ok",
      turns: 2,
      input: 500,
      output: 350,
      cache_read: 0,
      cache_write: 0,
      cost_usd: 0.2,
      model: "claude-sonnet-5-5",
    };
    insertUsage(db, usage);
    bus.emit({ type: "run.finished", run: finished, usage });

    // 6. runners_idle (все исполнители закончили, задач в new/work нет)
    db.prepare("UPDATE tasks SET status = 'done', merged = '2026-11-28 11:00' WHERE project_id = ? AND id = ?").run(pid, tid);
    bus.emit({ type: "runner.state", project_id: pid, name: "dev-1", task_id: null, alive: true, idle: false });
    bus.emit({ type: "runner.state", project_id: pid, name: "dev-1", task_id: null, alive: false, idle: false, reason: "задач больше нет, выхожу" });

    // 7. orchestra_waiting (оркестр на паузе)
    const orchestra: Orchestra = {
      id: 7,
      project_id: pid,
      goal: "Спроектировать уведомления",
      status: "paused",
      autopilot: false,
      autopilot_swarm: false,
      max_rounds: 12,
      max_cost: 5,
      plan_id: null,
      main_task_id: null,
      report: "",
      created: "2026-11-28 11:00:00",
      updated: "2026-11-28 11:30:00",
    };
    // пауза владельцем с сайта (без системного сообщения раундов) — не уведомление
    bus.emit({ type: "orchestra.changed", project_id: pid, orchestra });
    assert.equal(listNotifications(db).items.length, 6);
    bus.emit({ type: "orchestra.changed", project_id: pid, orchestra: { ...orchestra, status: "running" } });
    // раунды: блокирующий вопрос владельцу → системное сообщение и пауза
    bus.emit({
      type: "orchestra.message",
      project_id: pid,
      orchestra_id: 7,
      build: 1,
      message: {
        id: 1,
        build_id: 1,
        author: "orchestrator",
        to: [],
        kind: "system",
        text: "Ждём ответа владельца",
        reply_to: null,
        blocking: false,
        round: 2,
        run_id: null,
        task_id: null,
        created: "2026-11-28 11:30:00",
      },
    });
    bus.emit({ type: "orchestra.changed", project_id: pid, orchestra });

    const all = listNotifications(db).items.reverse();
    assert.deepEqual(
      all.map((n) => n.kind),
      ["hold_question", "failed", "ready_to_accept", "merged", "quota_warn", "runners_idle", "orchestra_waiting"],
    );
    assert.equal(socketEvents.length, 7);
    assert.equal(all[0]!.task_id, tid);
    assert.equal(all[0]!.url, `/p/${pid}/tasks/${tid}`);
    assert.equal(all[4]!.url, "/limits");
    assert.equal(all[5]!.url, `/p/${pid}`);
    assert.equal(all[6]!.url, `/p/${pid}/orchestras/7`);
  } finally {
    notifier.dispose();
    db.close();
  }
});

test("failed создаётся от bounced, падения движка, исчерпания лимита и упавшего плана", () => {
  const fixedNow = new Date(2026, 10, 28, 12, 0, 0);
  const { db, bus, project, notifier } = setup({ now: () => fixedNow });
  try {
    const pid = project.id;
    addTaskRow(db, pid, "SPR-32-SERVER-A", "new");
    addTaskRow(db, pid, "SPR-32-SERVER-B", "work");
    addTaskRow(db, pid, "SPR-32-SERVER-C", "work");

    // возврат при слиянии
    bus.emit(taskEvent(pid, "SPR-32-SERVER-A", "bounced", "СЛИЯНИЕ НЕ ПРОШЛО: конфликт в app.ts", "sheber"));

    // падение движка (run.finished status = error)
    const runErr: Run = {
      id: 10,
      project_id: pid,
      task_id: "SPR-32-SERVER-B",
      agent: "dev-1",
      role: "worker",
      engine: "claude",
      started: "2026-11-28 11:50:00",
      finished: "2026-11-28 11:51:00",
      status: "error",
      exit_code: 1,
      seconds: 60,
    };
    bus.emit({ type: "run.event", run_id: 10, project_id: pid, task_id: "SPR-32-SERVER-B", event: { type: "end", exit_code: 1, error: "crash" } });
    bus.emit({ type: "run.finished", run: runErr, usage: null });

    // исчерпан лимит движка
    const runLimit: Run = { ...runErr, id: 11, task_id: "SPR-32-SERVER-C" };
    bus.emit({
      type: "run.event",
      run_id: 11,
      project_id: pid,
      task_id: "SPR-32-SERVER-C",
      event: { type: "end", exit_code: 1, error: "Claude usage limit reached. Your limit will reset at 3pm" },
    });
    bus.emit({ type: "run.finished", run: runLimit, usage: null });

    // упавший план
    const plan: Plan = {
      id: 3,
      project_id: pid,
      goal: "Сделать план",
      kind: "tasks",
      status: "failed",
      engine: "claude",
      max_turns: 80,
      run_id: null,
      summary: "",
      questions: "",
      error: "lead не создал ни одной задачи",
      file_errors: [],
      created: "2026-11-28 11:00:00",
      updated: "2026-11-28 11:10:00",
    };
    bus.emit({ type: "plan.changed", project_id: pid, plan });

    const items = listNotifications(db).items.reverse();
    assert.equal(items.length, 4);
    assert.ok(items.every((n) => n.kind === "failed"));
    assert.match(items[0]!.title, /Слияние не прошло/);
    assert.match(items[1]!.title, /Сбой движка/);
    assert.match(items[2]!.title, /Лимит движка/);
    assert.equal(items[2]!.url, "/limits");
    assert.equal(items[3]!.url, `/p/${pid}/plans/3`);
  } finally {
    notifier.dispose();
    db.close();
  }
});

test("ready_to_accept не создаётся при включённом auto_merge, но создаётся при to_review", () => {
  const { db, bus, project, notifier } = setup({ autoMerge: true });
  try {
    const pid = project.id;
    const tid = "SPR-32-SERVER-AM";
    addTaskRow(db, pid, tid, "done");

    bus.emit(taskEvent(pid, tid, "done", "готово, проверка check прошла"));
    assert.equal(listNotifications(db).items.length, 0);

    bus.emit(taskEvent(pid, tid, "to_review", "готово, ждёт проверки"));
    const items = listNotifications(db).items;
    assert.equal(items.length, 1);
    assert.equal(items[0]!.kind, "ready_to_accept");
  } finally {
    notifier.dispose();
    db.close();
  }
});

test("дубли не плодятся: повторный hold без resume — одна запись, после resume — новая", () => {
  const { db, bus, project, notifier } = setup();
  try {
    const pid = project.id;
    const tid = "SPR-32-SERVER-DUP";
    addTaskRow(db, pid, tid, "work");

    bus.emit(taskEvent(pid, tid, "hold", "HOLD: первый вопрос"));
    bus.emit(taskEvent(pid, tid, "note", "какая-то заметка"));
    bus.emit(taskEvent(pid, tid, "hold", "HOLD: повторная пауза без resume"));
    assert.equal(listNotifications(db).items.length, 1);

    bus.emit(taskEvent(pid, tid, "resume", "снята с hold, вернулась в new", "lead"));
    bus.emit(taskEvent(pid, tid, "hold", "HOLD: второй вопрос после resume"));
    const items = listNotifications(db).items;
    assert.equal(items.length, 2);
    assert.equal(items[0]!.text, "второй вопрос после resume");

    // повторный check_failed подряд по одной задаче — одна запись
    bus.emit(taskEvent(pid, tid, "check_failed", "закрытие отклонено: 1", "sheber"));
    bus.emit(taskEvent(pid, tid, "check_failed", "закрытие отклонено: 2", "sheber"));
    assert.equal(listNotifications(db).items.filter((n) => n.kind === "failed").length, 1);
  } finally {
    notifier.dispose();
    db.close();
  }
});

test("runners_idle: срабатывает только когда последний исполнитель вышел и задач нет", () => {
  const { db, bus, project, notifier } = setup();
  try {
    const pid = project.id;
    // два исполнителя работают
    bus.emit({ type: "runner.state", project_id: pid, name: "dev-1", task_id: null, alive: true, idle: false });
    bus.emit({ type: "runner.state", project_id: pid, name: "dev-2", task_id: null, alive: true, idle: false });
    // вышел первый — второй ещё жив
    bus.emit({ type: "runner.state", project_id: pid, name: "dev-1", task_id: null, alive: false, idle: false, reason: "задач больше нет, выхожу" });
    assert.equal(listNotifications(db).items.length, 0);
    // второй остановлен вручную — не runners_idle
    bus.emit({ type: "runner.state", project_id: pid, name: "dev-2", task_id: null, alive: false, idle: false, reason: "остановлен" });
    assert.equal(listNotifications(db).items.length, 0);

    // есть невыполненная задача в new — не runners_idle
    addTaskRow(db, pid, "SPR-32-SERVER-OPEN", "new");
    bus.emit({ type: "runner.state", project_id: pid, name: "dev-3", task_id: null, alive: true, idle: false });
    bus.emit({ type: "runner.state", project_id: pid, name: "dev-3", task_id: null, alive: false, idle: false, reason: "задач больше нет, выхожу" });
    assert.equal(listNotifications(db).items.length, 0);

    // закрыли задачу, последний исполнитель вышел — runners_idle
    db.prepare("UPDATE tasks SET status = 'done', merged = '2026-11-28 11:00' WHERE project_id = ?").run(pid);
    bus.emit({ type: "runner.state", project_id: pid, name: "dev-3", task_id: null, alive: true, idle: false });
    bus.emit({ type: "runner.state", project_id: pid, name: "dev-3", task_id: null, alive: false, idle: false, reason: "задач больше нет, выхожу" });
    assert.equal(listNotifications(db).items.length, 1);
    assert.equal(listNotifications(db).items[0]!.kind, "runners_idle");
  } finally {
    notifier.dispose();
    db.close();
  }
});

test("runners_idle не сообщает о завершении при паузе, проверке или ожидании слияния", () => {
  const { db, bus, project, notifier } = setup();
  try {
    const tid = "SPR-32-SERVER-WAIT";
    addTaskRow(db, project.id, tid, "hold");
    for (const status of ["hold", "review", "done"]) {
      db.prepare("UPDATE tasks SET status = ? WHERE project_id = ? AND id = ?").run(status, project.id, tid);
      bus.emit({ type: "runner.state", project_id: project.id, name: "dev-1", task_id: null, alive: true, idle: false });
      bus.emit({ type: "runner.state", project_id: project.id, name: "dev-1", task_id: null, alive: false, idle: false, reason: "задач больше нет, выхожу" });
      assert.equal(listNotifications(db).items.length, 0, status);
    }
  } finally {
    notifier.dispose();
    db.close();
  }
});

test("тихие часы: подавляют каналы кроме app и учитывают переход через полночь", () => {
  assert.equal(isQuietHours(null, new Date(2026, 10, 28, 2, 0)), false);
  assert.equal(isQuietHours({ from: "23:00", to: "08:00" }, new Date(2026, 10, 28, 23, 0)), true);
  assert.equal(isQuietHours({ from: "23:00", to: "08:00" }, new Date(2026, 10, 28, 2, 30)), true);
  assert.equal(isQuietHours({ from: "23:00", to: "08:00" }, new Date(2026, 10, 28, 8, 0)), false);
  assert.equal(isQuietHours({ from: "01:00", to: "06:00" }, new Date(2026, 10, 28, 3, 0)), true);
  assert.equal(isQuietHours({ from: "01:00", to: "06:00" }, new Date(2026, 10, 28, 10, 0)), false);

  let clock = new Date(2026, 10, 28, 23, 30, 0);
  const { db, bus, project, received, notifier } = setup({ now: () => clock });
  try {
    setNotificationSettings(db, {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      rules: {
        ...DEFAULT_NOTIFICATION_SETTINGS.rules,
        hold_question: { app: true, browser: true, telegram: true },
      },
      quiet_hours: { from: "23:00", to: "08:00" },
    });
    const pid = project.id;
    addTaskRow(db, pid, "SPR-32-SERVER-Q1", "work");
    addTaskRow(db, pid, "SPR-32-SERVER-Q2", "work");

    // В тихие часы: app есть, browser и telegram выключены
    bus.emit(taskEvent(pid, "SPR-32-SERVER-Q1", "hold", "HOLD: ночной вопрос"));
    assert.equal(received.length, 1);
    assert.deepEqual(received[0]!.channels, { app: true, browser: false, telegram: false });
    assert.deepEqual(received[0]!.notification.channels, ["app"]);

    // Утром после 08:00: все три канала активны
    clock = new Date(2026, 10, 28, 9, 0, 0);
    bus.emit(taskEvent(pid, "SPR-32-SERVER-Q2", "hold", "HOLD: утренний вопрос"));
    assert.equal(received.length, 2);
    assert.deepEqual(received[1]!.channels, { app: true, browser: true, telegram: true });
    assert.deepEqual(received[1]!.notification.channels, ["app", "browser", "telegram"]);
  } finally {
    notifier.dispose();
    db.close();
  }
});

test("quota_warn: не чаще раза в окно и снова в следующем окне; потолок проекта > 80%", () => {
  let clock = new Date(2026, 10, 28, 10, 0, 0);
  const { db, bus, project, notifier } = setup({ now: () => clock, budgetUsd: 10 });
  try {
    const pid = project.id;
    setEngineLimits(db, { engines: { claude: { ...DEFAULT_ENGINE_LIMIT, window_hours: 5, window_tokens: 1000 } } });

    const emitRun = (tokens: number, costUsd: number) => {
      const started = nowSecond(clock);
      const r = insertRun(db, { project_id: pid, task_id: null, agent: "dev-1", role: "worker", engine: "claude", started });
      const fin = finishRun(db, r.id, { finished: started, status: "ok", exit_code: 0, seconds: 5 });
      const u = { run_id: r.id, status: "ok", turns: 1, input: tokens, output: 0, cache_read: 0, cache_write: 0, cost_usd: costUsd, model: "m" };
      insertUsage(db, u);
      bus.emit({ type: "run.finished", run: fin, usage: u });
    };

    // Первый запуск в окне: 850/1000 токенов (85%), $1/$10 проекта → 1 quota_warn по движку
    emitRun(850, 1);
    assert.equal(listNotifications(db).items.filter((n) => n.kind === "quota_warn").length, 1);

    // Второй запуск в том же окне (+10 минут): 950/1000 → дубля по окну движка нет!
    clock = new Date(clock.getTime() + 10 * 60_000);
    emitRun(100, 1);
    assert.equal(listNotifications(db).items.filter((n) => n.kind === "quota_warn").length, 1);

    // Довели расход проекта за сегодня до $8.5 из $10 (85%) → 1 quota_warn по проекту
    clock = new Date(clock.getTime() + 10 * 60_000);
    emitRun(10, 6.5);
    assert.equal(listNotifications(db).items.filter((n) => n.kind === "quota_warn").length, 2);

    // Ещё запуск сегодня: ни движок (то же окно), ни проект (тот же день) не дублируются
    clock = new Date(clock.getTime() + 10 * 60_000);
    emitRun(10, 0.5);
    assert.equal(listNotifications(db).items.filter((n) => n.kind === "quota_warn").length, 2);

    // Прошло 6 часов (окно 5 ч сбросилось): новый запуск на 850 токенов → новый quota_warn по движку
    clock = new Date(clock.getTime() + 6 * 3_600_000);
    emitRun(850, 0.1);
    assert.equal(listNotifications(db).items.filter((n) => n.kind === "quota_warn").length, 3);
  } finally {
    notifier.dispose();
    db.close();
  }
});

test("фильтр проектов и устойчивость реестра каналов к ошибке подписчика", () => {
  const { db, bus, project, channels, received, notifier } = setup();
  try {
    const other = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/sheber-notify-other" }), "2026-11-28 00:00");
    // сломанный канал не должен ронять остальные
    channels.register({
      name: "broken",
      send() {
        throw new Error("boom");
      },
    });
    setNotificationSettings(db, { ...DEFAULT_NOTIFICATION_SETTINGS, projects: [project.id] });

    bus.emit(taskEvent(other.id, "SPR-32-SERVER-X", "merged", "влита в main"));
    assert.equal(listNotifications(db).items.length, 0);

    bus.emit(taskEvent(project.id, "SPR-32-SERVER-Y", "merged", "влита в main"));
    assert.equal(listNotifications(db).items.length, 1);
    assert.equal(received.length, 1);

    // проверка что обновление проекта не ломает уведомления
    updateProject(db, project.id, { name: "renamed" });
  } finally {
    notifier.dispose();
    db.close();
  }
});

test("Jev в тихие часы: срочный вопрос уходит в Telegram и браузер с пометкой, обычный — нет", async () => {
  const scores: Record<string, number> = { "HOLD: всё встало, прод лежит": 1.9, "HOLD: какой цвет кнопки?": 0.3 };
  const asked: { text: string }[] = [];
  const jev: JevClient = {
    async ask(state) {
      const st = state as { text: string };
      asked.push(st);
      const key = Object.keys(scores).find((k) => st.text.includes(k.replace(/^HOLD: /, "")))!;
      return { urgency: { type: "score", score: scores[key]!, confidence: 0.9 } as JevAnswer };
    },
  };
  const { db, bus, project, received, notifier } = setup({ now: () => new Date(2026, 10, 28, 2, 0, 0), jev });
  try {
    setNotificationSettings(db, {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      rules: { ...DEFAULT_NOTIFICATION_SETTINGS.rules, hold_question: { app: true, browser: false, telegram: true } },
      quiet_hours: { from: "23:00", to: "08:00" },
    });
    const pid = project.id;
    addTaskRow(db, pid, "SPR-32-SERVER-U1", "work");
    addTaskRow(db, pid, "SPR-32-SERVER-U2", "work");
    bus.emit(taskEvent(pid, "SPR-32-SERVER-U1", "hold", "HOLD: всё встало, прод лежит"));
    bus.emit(taskEvent(pid, "SPR-32-SERVER-U2", "hold", "HOLD: какой цвет кнопки?"));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(asked.length, 2);
    // два тихих уведомления в app и одно срочное повторно — во внешние каналы правила
    assert.equal(received.length, 3);
    const loud = received[2]!;
    assert.deepEqual(loud.channels, { app: true, browser: false, telegram: true });
    assert.match(loud.notification.title, /^🔔 Срочно: /);
    assert.equal(loud.notification.task_id, "SPR-32-SERVER-U1");
  } finally {
    notifier.dispose();
    db.close();
  }
});
