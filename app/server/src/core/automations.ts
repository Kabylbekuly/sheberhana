import type { DatabaseSync } from "node:sqlite";
import {
  AUTOMATION_HOURLY_MAX,
  AUTOMATION_TASK_COOLDOWN_MIN,
  automationWho,
  cronMatches,
  parseCron,
} from "@sheberhana/shared";
import type { Automation, AutomationRole, AutomationThen, ServerEvent, Task } from "@sheberhana/shared";
import {
  automationChecked,
  countAutomationFires,
  getAutomation,
  insertAutomationFire,
  listAutomations,
  pruneAutomationFires,
  updateAutomation,
} from "../db/automations.ts";
import { getProject } from "../db/projects.ts";
import { getTask, listTasks } from "../db/tasks.ts";
import type { Board } from "./board.ts";
import type { EventBus } from "./bus.ts";
import { nowMinute, nowSecond } from "./time.ts";

// Автоматизации «когда → то»: подписка на шину (статус, влитие, возврат) и тик расписания (runner/scheduler.ts).
// Четыре пары, без общего языка правил — см. AUTOMATION_PAIRS в @sheberhana/shared.
// Защита от петель: правило на одну задачу — не чаще раза в AUTOMATION_TASK_COOLDOWN_MIN минут;
// AUTOMATION_HOURLY_MAX срабатываний за час — правило выключается с причиной (пункт в «Ждёт меня»).
// Каждое срабатывание — запись в журнале задачи от automation:<id>.

/** Действия, которые требуют пула и планировщика: app.ts даёт настоящие, тесты — подмену. */
export interface AutomationActions {
  /** Запустить исполнителя роли на задачу; вернуть, кого запустили. */
  startRole(projectId: number, taskId: string, role: AutomationRole): string | Promise<string>;
  /** Техлид предлагает разрезать задачу или дописать контекст (план на утверждение); вернуть, что запущено. */
  leadSplit(projectId: number, taskId: string, text: string): string | Promise<string>;
}

/** Часть пула и планировщика, нужная действиям (runner/pool.ts, planning/planner.ts). */
export interface ActionPool {
  startOnly(projectId: number, req: { only: (task: Task) => boolean; prefix?: string }): { name: string };
}
export interface ActionPlanner {
  startQuickTask(projectId: number, data: { text: string }): Promise<{ id: number }>;
}

/**
 * Настоящие действия сервиса: исполнитель роли — пулом на эту задачу (worker берёт её в new, reviewer — на проверке),
 * разрез — быстрой задачей техлида (план на утверждение).
 */
export function poolActions(deps: { db: DatabaseSync; pool: ActionPool; planner?: ActionPlanner }): AutomationActions {
  const { db, pool, planner } = deps;
  return {
    startRole(pid, taskId, role) {
      const project = getProject(db, pid);
      if (!project) throw new Error(`проекта ${pid} нет`);
      if (role === "reviewer" && !project.review) throw new Error("в проекте проверка выключена — проверяющему нечего делать");
      const want = role === "worker" ? "new" : "review";
      const { name } = pool.startOnly(pid, { only: (t) => t.id === taskId && t.status === want, prefix: "auto" });
      return `запущен ${role === "worker" ? "исполнитель" : "проверяющий"} ${name}`;
    },
    async leadSplit(pid, _taskId, text) {
      if (!planner) throw new Error("планирование не настроено");
      const plan = await planner.startQuickTask(pid, { text });
      return `техлид готовит план №${plan.id} на утверждение`;
    },
  };
}

export interface AutomationDeps {
  db: DatabaseSync;
  bus: EventBus;
  board: Board;
  actions: AutomationActions;
  /** Подмена времени (тесты). */
  now?: () => Date;
}

/** Пропущенные минуты cron считаются не дальше, чем на столько назад. */
const MISSED_SCAN_MIN = 7 * 24 * 60;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function minuteDate(m: string): Date {
  const [d, t] = m.split(" ") as [string, string];
  const [y, mo, day] = d.split("-").map(Number) as [number, number, number];
  const [h, mi] = t.split(":").map(Number) as [number, number];
  return new Date(y, mo - 1, day, h, mi);
}

function stamp(d: Date): string {
  return nowMinute(d).replace(/[-: ]/g, "");
}

export const LOOP_REASON = `сработало ${AUTOMATION_HOURLY_MAX} раз за час — похоже на петлю, правило выключено; проверьте его и включите снова`;

export function leadSplitText(task: Task, times: number, note?: string): string {
  return [
    `Задача ${task.id} «${task.title}» вернулась ${times}-й раз.`,
    "Прочитай её описание, журнал и замечания возвратов и предложи одно из двух:",
    "разрезать на подзадачи поменьше или дописать в описание недостающий контекст (критерии, файлы, ограничения).",
    note?.trim() ? `Дополнительно: ${note.trim()}` : "",
  ]
    .filter((s) => s !== "")
    .join(" ");
}

export function createAutomations(deps: AutomationDeps) {
  const { db, bus, board, actions } = deps;
  const now = deps.now ?? (() => new Date());
  const pending = new Set<Promise<void>>();

  // последний известный статус задач: переход виден только при отличии от него
  const statuses = new Map<string, string>();
  const key = (pid: number, id: string) => `${pid}\u0000${id}`;
  for (const row of db.prepare("SELECT project_id, id, status FROM tasks").all() as { project_id: number; id: string; status: string }[]) {
    statuses.set(key(Number(row.project_id), row.id), row.status);
  }

  function journal(rule: Automation, taskId: string, text: string): void {
    try {
      board.note(rule.project_id, taskId, automationWho(rule.id), text);
    } catch {
      // задачу успели удалить — журнал не важнее самого правила
    }
  }

  function finish(rule: Automation, taskId: string, result: string, failed: boolean): void {
    updateAutomation(db, rule.id, { last_result: failed ? `ошибка: ${result}` : result });
    if (taskId) journal(rule, taskId, `автоматизация №${rule.id}: ${failed ? "не удалось — " : ""}${result}`);
  }

  /**
   * Срабатывание правила по задаче taskId ('' — без задачи, cron). Проверки петель, запись, действие, журнал.
   * action возвращает итог и, если задача появилась только сейчас (create_task), её ID для журнала.
   */
  function fire(ruleId: number, taskId: string, action: () => { result: string; taskId?: string } | Promise<{ result: string; taskId?: string }>): void {
    const rule = getAutomation(db, ruleId);
    if (!rule || !rule.enabled) return;
    const d = now();
    const at = nowSecond(d);
    if (taskId) {
      const since = nowSecond(new Date(d.getTime() - AUTOMATION_TASK_COOLDOWN_MIN * 60_000));
      if (countAutomationFires(db, rule.id, since, taskId) > 0) {
        updateAutomation(db, rule.id, {
          last_result: `пропущено: на ${taskId} уже срабатывало за последние ${AUTOMATION_TASK_COOLDOWN_MIN} минут`,
        });
        return;
      }
    }
    const hourAgo = nowSecond(new Date(d.getTime() - 60 * 60_000));
    pruneAutomationFires(db, hourAgo);
    insertAutomationFire(db, rule.id, taskId, at);
    const loop = countAutomationFires(db, rule.id, hourAgo) >= AUTOMATION_HOURLY_MAX;
    updateAutomation(db, rule.id, {
      last_run: at,
      runs: rule.runs + 1,
      ...(loop ? { enabled: false, disabled_reason: LOOP_REASON } : {}),
    });
    // запись о петле — после итога действия, чтобы в журнале она была последней
    const loopNote = (id: string) => {
      if (loop && id) journal(rule, id, `автоматизация №${rule.id}: ${LOOP_REASON}`);
    };
    // запись итога сама может упасть (база закрыта) — это не должно ронять процесс отклонённым промисом
    const safe = (f: () => void) => {
      try {
        f();
      } catch (e) {
        console.error(`автоматизация №${rule.id}: не удалось записать итог — ${message(e)}`);
      }
    };
    const done = (r: { result: string; taskId?: string }) =>
      safe(() => {
        finish(rule, r.taskId ?? taskId, r.result, false);
        loopNote(r.taskId ?? taskId);
      });
    const failed = (e: unknown) =>
      safe(() => {
        finish(rule, taskId, message(e), true);
        loopNote(taskId);
      });
    let out: { result: string; taskId?: string } | Promise<{ result: string; taskId?: string }>;
    try {
      out = action();
    } catch (e) {
      failed(e);
      return;
    }
    if (out instanceof Promise) {
      const p: Promise<void> = out.then(done, failed).finally(() => pending.delete(p));
      pending.add(p);
    } else {
      done(out);
    }
  }

  /** Одно правило не должно обрывать проверку остальных: ошибка (например, базы в fire) — в консоль и в итог правила. */
  function guard(ruleId: number, f: () => void): void {
    try {
      f();
    } catch (e) {
      console.error(`автоматизация №${ruleId}: ${message(e)}`);
      try {
        updateAutomation(db, ruleId, { last_result: `ошибка: ${message(e)}` });
      } catch {
        // база недоступна — запись в консоли уже есть
      }
    }
  }

  /** Итог действия: строка сразу или обещание строки — без лишнего ожидания для синхронных действий. */
  function result(r: string | Promise<string>): { result: string } | Promise<{ result: string }> {
    return r instanceof Promise ? r.then((s) => ({ result: s })) : { result: r };
  }

  const areaOk = (area: string | undefined, task: Task) => area === undefined || task.area === area;

  function onStatus(task: Task): void {
    const k = key(task.project_id, task.id);
    const prev = statuses.get(k);
    statuses.set(k, task.status);
    if (prev === task.status) return;
    for (const rule of listAutomations(db, { projectId: task.project_id, whenKind: "task.status", enabled: true })) {
      if (rule.when.kind !== "task.status" || rule.then.kind !== "start_role") continue;
      if (rule.when.status !== task.status || !areaOk(rule.when.area, task)) continue;
      const role = rule.then.role;
      guard(rule.id, () => fire(rule.id, task.id, () => result(actions.startRole(task.project_id, task.id, role))));
    }
  }

  function onMerged(projectId: number, taskId: string): void {
    for (const rule of listAutomations(db, { projectId, whenKind: "task.merged", enabled: true })) {
      if (rule.when.kind !== "task.merged" || rule.then.kind !== "ready_task" || rule.when.task_id !== taskId) continue;
      const target = rule.then.task_id;
      guard(rule.id, () =>
        fire(rule.id, taskId, () => {
          const t = getTask(db, projectId, target);
          if (!t) throw new Error(`черновика ${target} нет в проекте`);
          if (t.status !== "draft") return { result: `${target} уже не черновик (${t.status}) — ничего не делаю` };
          board.ready(projectId, [target]);
          journal(rule, target, `автоматизация №${rule.id}: черновик снят — влита ${taskId}`);
          return { result: `черновик ${target} переведён в new` };
        }),
      );
    }
  }

  function onReturned(projectId: number, taskId: string): void {
    const task = getTask(db, projectId, taskId);
    if (!task) return;
    for (const rule of listAutomations(db, { projectId, whenKind: "task.returned", enabled: true })) {
      if (rule.when.kind !== "task.returned" || rule.then.kind !== "lead_split") continue;
      if (task.returns !== rule.when.times || !areaOk(rule.when.area, task)) continue;
      const text = leadSplitText(task, task.returns, rule.then.note);
      guard(rule.id, () => fire(rule.id, taskId, () => result(actions.leadSplit(projectId, taskId, text))));
    }
  }

  function handle(ev: ServerEvent): void {
    if (ev.type === "task.changed") onStatus(ev.task);
    else if (ev.type === "task.event") {
      const kind = ev.event.kind;
      if (kind === "merged") onMerged(ev.project_id, ev.task_id);
      else if (kind === "reject" || kind === "owner_return") onReturned(ev.project_id, ev.task_id);
    }
  }

  const off = bus.on((ev) => {
    try {
      handle(ev);
    } catch (e) {
      console.error(`автоматизации: ${message(e)}`);
    }
  });

  function createFromTemplate(rule: Automation, then: Extract<AutomationThen, { kind: "create_task" }>, d: Date): { result: string; taskId: string } {
    const projectId = rule.project_id;
    const sprints = listTasks(db, projectId).map((t) => t.sprint);
    const sprint = sprints.length > 0 ? Math.max(...sprints) : 1;
    const base = `SPR-${sprint}-${then.area}-${then.name}_${stamp(d)}`;
    // два правила с одним шаблоном в одну минуту — второй ID с номером правила
    const id = getTask(db, projectId, base) ? `${base}_${rule.id}` : base;
    board.create(projectId, {
      id,
      title: then.title,
      priority: then.priority,
      // по умолчанию черновик: правило по расписанию не запускает работу без владельца
      ...(then.draft !== false ? { draft: true } : {}),
      ...(then.scope ? { scope: then.scope } : {}),
      ...(then.body !== undefined ? { body: then.body } : {}),
    });
    return { result: `создана задача ${id}`, taskId: id };
  }

  /**
   * Проверка расписания на минуту d: правило срабатывает не больше раза на минуту; пропущенные с прошлой проверки
   * минуты (сервис был выключен) не догоняются — только запись «пропущено» в итоге правила.
   */
  function tick(d: Date = now()): void {
    const minute = nowMinute(d);
    // ошибка одного правила (в том числе синхронная в fire) не обрывает проверку остальных; она — в итоге правила
    for (const rule of listAutomations(db, { whenKind: "cron", enabled: true })) guard(rule.id, () => checkCron(rule, d, minute));
  }

  function checkCron(rule: Automation, d: Date, minute: string): void {
    if (rule.when.kind !== "cron" || rule.then.kind !== "create_task") return;
    const parsed = parseCron(rule.when.expr);
    if (!parsed.ok) return;
    const checked = automationChecked(db, rule.id);
    if (checked === minute) return;
    updateAutomation(db, rule.id, { checked: minute });
    let skipped = "";
    if (checked !== null) {
      const from = Math.max(minuteDate(checked).getTime() + 60_000, minuteDate(minute).getTime() - MISSED_SCAN_MIN * 60_000);
      const missed: string[] = [];
      for (let t = from; t < minuteDate(minute).getTime(); t += 60_000) {
        const m = new Date(t);
        if (cronMatches(parsed.cron, m)) missed.push(nowMinute(m));
      }
      if (missed.length > 0) {
        const span = missed.length === 1 ? missed[0] : `${missed[0]} … ${missed.at(-1)}`;
        skipped = `пропущено (сервис был выключен): ${missed.length} — ${span}`;
        updateAutomation(db, rule.id, { last_result: skipped });
      }
    }
    if (!cronMatches(parsed.cron, d)) return;
    const then = rule.then;
    fire(rule.id, "", () => createFromTemplate(rule, then, d));
    // итог срабатывания не стирает запись о пропуске
    const after = getAutomation(db, rule.id);
    if (skipped && after && after.last_result !== skipped) updateAutomation(db, rule.id, { last_result: `${after.last_result}; ${skipped}` });
  }

  return {
    tick,
    /** Дождаться начатых действий (тесты, остановка). */
    async idle(): Promise<void> {
      while (pending.size > 0) await Promise.all([...pending]);
    },
    dispose(): void {
      off();
    },
  };
}

export type Automations = ReturnType<typeof createAutomations>;
