import type { DatabaseSync } from "node:sqlite";
import { AUTOPILOT_HOLD_KINDS, isFreeScope } from "@sheberhana/shared";
import type { AttentionKind, AutopilotAction, AutopilotActionKind, AutopilotDecision, AutopilotJudge, Runner } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { isHumanTask } from "../core/rules.ts";
import { nowSecond } from "../core/time.ts";
import { autopilotProjects, claimAction, countActionsSince, disableAutopilot, finishAction, getAction, getAutopilot, markUndone } from "../db/autopilot.ts";
import { listTasks } from "../db/tasks.ts";
import { listAttention } from "../overview/attention.ts";
import { actRewriteCard, undoRewriteCard } from "./act-card.ts";
import type { ActCardDeps } from "./act-card.ts";
import { actEnv, ENV_ACTIONS, undoEnv } from "./act-env.ts";
import { actOwnerTodo, undoOwnerTodo } from "./act-human.ts";
import { actJudge, undoJudge } from "./act-judge.ts";
import type { ActJudgeDeps } from "./act-judge.ts";
import { actPermission, undoPermission } from "./act-permission.ts";
import type { ActPermissionDeps } from "./act-permission.ts";
import { actRecheck, undoRecheck } from "./act-recheck.ts";
import type { ActRecheckDeps } from "./act-recheck.ts";
import { actRetry, RETRY_ACTIONS, undoRetry } from "./act-retry.ts";
import { actSimple, undoSimple } from "./act-simple.ts";
import type { ActSimpleDeps } from "./act-simple.ts";
import { decide, decideScope } from "./decide.ts";
import type { DecideEngines } from "./decide.ts";

// Проход автопилота: по проектам, где он включён, — пункты «Ждёт меня», решение, действие и журнал.
// Каждый пункт в одном состоянии занимается в журнале один раз (claimAction), действий в час — не больше hourly_max.

export interface AutopilotDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  mergeQueue: ActSimpleDeps["mergeQueue"];
  swarm?: ActSimpleDeps["swarm"];
  /** Исполнители проекта (pool.list): живые не дают пунктам «молчит» и т. п. стать решаемыми. */
  listRunners: (projectId: number) => Runner[];
  waitTaskFree?: (projectId: number, taskId: string) => Promise<string | null>;
  engines: DecideEngines;
  /** Папки планов и логов — ходу судьи (judge-run.ts). */
  plansDir?: string | undefined;
  logsDir?: string | undefined;
  /** Подмена хода судьи (тесты). */
  runJudge?: ActJudgeDeps["runJudge"];
  /** Подмена хода судьи разрешения команды (тесты). */
  runPermissionJudge?: ActPermissionDeps["runPermissionJudge"];
  /** Подмена хода техлида правки карточки (тесты). */
  runCardLead?: ActCardDeps["runCardLead"];
  /** Подмена повторной проверки (тесты); по умолчанию runCheck — всегда в песочнице. */
  check?: ActRecheckDeps["check"];
  /** Подмена времени (тесты). */
  now?: () => Date;
}

const UNDO_DENIED = "это решение отменить нельзя";

const RETRY = new Set<AutopilotActionKind>(RETRY_ACTIONS);
const ENV = new Set<AutopilotActionKind>(ENV_ACTIONS);
const HOLD_KINDS = new Set<AttentionKind>(AUTOPILOT_HOLD_KINDS);

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function hourlyReason(count: number, max: number): string {
  return `за час сделано ${count} действий автопилота (предел ${max}) — похоже на петлю, автопилот выключен; проверьте журнал и включите снова`;
}

function publicAction(a: AutopilotAction & { undo?: unknown }): AutopilotAction {
  const { undo: _undo, ...rest } = a;
  return rest;
}

export function createAutopilot(deps: AutopilotDeps) {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  let running: Promise<void> | null = null;
  let again = false;
  let disposed = false;

  // заметку в журнал задачи пишут сами act-функции — runner её не дублирует
  const act = (d: AutopilotDecision): Promise<{ text: string; undo: unknown | null; judge?: AutopilotJudge }> =>
    d.action === "judge_answer"
      ? actJudge(deps, d)
      : d.action === "judge_permission"
        ? actPermission(deps, d)
        : ENV.has(d.action)
          ? actEnv(deps, d)
          : d.action === "rewrite_card"
            ? actRewriteCard(deps, d)
            : d.action === "recheck_sandbox"
              ? actRecheck(deps, d)
              : d.action === "close_owner_todo"
                ? actOwnerTodo(deps, d)
                : RETRY.has(d.action)
                  ? actRetry(deps, d)
                  : actSimple(deps, d);

  /** Предел действий в час: на пределе автопилот проекта выключается с причиной. true — можно действовать. */
  function underLimit(pid: number): boolean {
    const settings = getAutopilot(db, pid);
    const since = nowSecond(new Date(now().getTime() - 60 * 60_000));
    const count = countActionsSince(db, pid, since);
    if (count < settings.hourly_max) return true;
    disableAutopilot(db, pid, hourlyReason(count, settings.hourly_max), nowSecond(now()));
    return false;
  }

  /** Один пункт: claim, действие, итог. Сбой действия — запись failed, проход идёт дальше. */
  async function handle(d: AutopilotDecision): Promise<void> {
    const claimed = claimAction(db, {
      project_id: d.project_id,
      item_kind: d.item_kind,
      action: d.action,
      item_key: d.item_key,
      task_id: d.task_id ?? null,
      plan_id: d.plan_id ?? null,
      question_id: d.question_id ?? null,
      text: d.reason,
      created: nowSecond(now()),
    });
    if (!claimed) return;
    let res: { text: string; undo: unknown | null; judge?: AutopilotJudge };
    try {
      res = await act(d);
    } catch (e) {
      finishAction(db, claimed.id, "failed", `автопилот: не удалось — ${d.reason}`, null, message(e));
      return;
    }
    finishAction(db, claimed.id, "ok", res.text, res.undo, "", res.judge ?? null);
  }

  async function project(pid: number): Promise<void> {
    const items = listAttention(db, { runners: deps.listRunners(pid), project: pid, now: now() }).items;
    for (const item of items) {
      if (disposed) return;
      // владелец мог выключить автопилот посреди прохода; выключенный разбирает только виды пауз
      const settings = getAutopilot(db, pid);
      if (!settings.enabled && !HOLD_KINDS.has(item.kind)) continue;
      try {
        const res = decide(db, item, settings, deps.engines);
        if (!("decision" in res)) continue;
        if (!underLimit(pid)) return;
        await handle(res.decision);
      } catch (e) {
        console.error(`автопилот: проект ${pid}, пункт ${item.kind}: ${message(e)}`);
      }
    }
    // задачи в new с пустым scope не дают пункта «Ждёт меня» — техлид заполняет карточку сам
    for (const task of listTasks(db, pid)) {
      if (disposed) return;
      if (task.status !== "new" || task.owner || !isFreeScope(task.scope) || isHumanTask(task)) continue;
      try {
        const res = decideScope(db, task, getAutopilot(db, pid), deps.engines);
        if (!("decision" in res)) continue;
        if (!underLimit(pid)) return;
        await handle(res.decision);
      } catch (e) {
        console.error(`автопилот: проект ${pid}, пустой scope ${task.id}: ${message(e)}`);
      }
    }
  }

  /**
   * Проекты прохода: включённый автопилот или включённое «решать вопросы» (оно же по умолчанию, без строки
   * настройки). Сбой чтения не роняет проход (его ждут idle и остановка сервиса).
   */
  function projects(): number[] {
    try {
      return autopilotProjects(db);
    } catch (e) {
      console.error(`автопилот: список проектов: ${message(e)}`);
      return [];
    }
  }

  async function pass(): Promise<void> {
    do {
      again = false;
      for (const pid of projects()) {
        if (disposed) return;
        try {
          await project(pid);
        } catch (e) {
          console.error(`автопилот: проект ${pid}: ${message(e)}`);
        }
      }
    } while (again && !disposed);
  }

  /** Один проход; вызов во время прохода ставит «ещё раз» и ждёт его окончания. */
  function tick(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    const p = pass().finally(() => {
      if (running === p) running = null;
    });
    running = p;
    return p;
  }

  /** Отмена решения владельцем. */
  async function undo(actionId: number, by: string): Promise<AutopilotAction> {
    const a = getAction(db, actionId);
    if (!a || a.undone_at !== null || a.undo === null || a.undo === undefined) throw new BoardError("conflict", UNDO_DENIED);
    if (a.action === "judge_answer") undoJudge(deps, a);
    else if (a.action === "judge_permission") undoPermission(deps, a);
    else if (ENV.has(a.action)) undoEnv(deps, a);
    else if (a.action === "rewrite_card") undoRewriteCard(deps, a);
    else if (a.action === "recheck_sandbox") undoRecheck(deps, a);
    else if (a.action === "close_owner_todo") undoOwnerTodo(deps, a);
    else if (RETRY.has(a.action)) undoRetry(deps, a);
    else undoSimple(deps, a);
    markUndone(db, a.id, by, nowSecond(now()));
    return publicAction(getAction(db, a.id)!);
  }

  return {
    tick,
    undo,
    /** Дождаться конца текущего прохода (тесты, остановка сервиса). */
    async idle(): Promise<void> {
      while (running) await running;
    },
    dispose(): void {
      disposed = true;
    },
  };
}

export type Autopilot = ReturnType<typeof createAutopilot>;
