import type { DatabaseSync } from "node:sqlite";
import type { AutopilotAction, AutopilotActionKind, AutopilotDecision, AutopilotJudge, Runner } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { claimAction, countActionsSince, disableAutopilot, finishAction, getAction, getAutopilot, markUndone } from "../db/autopilot.ts";
import { listProjects } from "../db/projects.ts";
import { listAttention } from "../overview/attention.ts";
import { actJudge, undoJudge } from "./act-judge.ts";
import type { ActJudgeDeps } from "./act-judge.ts";
import { actRetry, RETRY_ACTIONS, undoRetry } from "./act-retry.ts";
import { actSimple, undoSimple } from "./act-simple.ts";
import type { ActSimpleDeps } from "./act-simple.ts";
import { decide } from "./decide.ts";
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
  /** Подмена времени (тесты). */
  now?: () => Date;
}

const UNDO_DENIED = "это решение отменить нельзя";

const RETRY = new Set<AutopilotActionKind>(RETRY_ACTIONS);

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
    d.action === "judge_answer" ? actJudge(deps, d) : RETRY.has(d.action) ? actRetry(deps, d) : actSimple(deps, d);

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
      // владелец мог выключить автопилот посреди прохода; выключенный решает только вопросы исполнителей
      const settings = getAutopilot(db, pid);
      if (!settings.enabled && item.kind !== "question") continue;
      try {
        const res = decide(db, item, settings, deps.engines);
        if (!("decision" in res)) continue;
        if (!underLimit(pid)) return;
        await handle(res.decision);
      } catch (e) {
        console.error(`автопилот: проект ${pid}, пункт ${item.kind}: ${message(e)}`);
      }
    }
  }

  /**
   * Проекты прохода: включённый автопилот или включённое «решать вопросы» (оно же по умолчанию, без строки
   * настройки). Сбой чтения не роняет проход (его ждут idle и остановка сервиса).
   */
  function projects(): number[] {
    try {
      return listProjects(db)
        .filter((p) => !p.archived)
        .filter((p) => {
          const s = getAutopilot(db, p.id);
          return s.enabled || s.judge_questions !== false;
        })
        .map((p) => p.id);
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
