import type { Agent, RoutingRules, Task } from "@sheberhana/shared";
import { chooseModel } from "../routing/choose.ts";
import type { ModelChoice } from "../routing/choose.ts";

// Движок и модель запуска: по задаче, по агенту, по правилу выбора модели.

/** Движок, модель и потолок ходов одного запуска. */
export interface EngineRun {
  engine: string;
  /** Аккаунт движка; нет поля — default. */
  accountId?: string;
  model?: string;
  maxTurns: number;
}

const NO_RULES: RoutingRules = { easy: null, normal: null, hard: null };

/** Движок, модель и потолок ходов запуска по выбору модели. */
export function engineOf(task: Task, c: ModelChoice): EngineRun {
  const out: EngineRun = { engine: c.engine, maxTurns: task.max_turns ?? 80 };
  if (c.model) out.model = c.model;
  return out;
}

/** Вход chooseModel без правил: модель задачи и агента, движок исполнителя, уровень — сложность задачи. */
export function choiceInput(task: Task, runnerEngine: string, agent?: Agent) {
  const base = task.complexity ?? "normal";
  const t: { engine?: string; model?: string } = {};
  if (task.engine) t.engine = task.engine;
  if (task.model) t.model = task.model;
  const a = agent ? (agent.model ? { engine: agent.engine, model: agent.model } : { engine: agent.engine }) : undefined;
  return { task: t, ...(a ? { agent: a } : {}), runnerEngine, base, level: base, project: NO_RULES, global: NO_RULES };
}

/** Движок и модель задачи, как task_engine: модель задачи — только для её движка (или claude). */
export function taskEngine(task: Task, fallback: string): EngineRun {
  return engineOf(task, chooseModel(choiceInput(task, fallback)));
}

/** Модель по правилу (проекта или общему) — только её повышают при неудачах. */
export function byRule(c: ModelChoice): boolean {
  return c.source === "project_rule" || c.source === "global_rule";
}

/** Причина выбора со строкой правила сбоев (пропуск пар, проба) — она уходит в runs.model_reason. */
export function withRule(reason: string, rule?: string): string {
  return rule ? `${reason}; ${rule}` : reason;
}

/**
 * Выбор модели для агента, выбранного безымянному исполнителю: движок и модель агента.
 * Источник и уровень — как у выбора по правилам, если это правило: так повышение при неудачах
 * считает и эти запуски (в rotate следующий уровень даёт агента с моделью дороже); иначе — «agent».
 * `rule` — строка правила сбоев от выбора агента, дописывается к причине.
 */
export function pickedChoice(ruled: ModelChoice, a: Agent, rule?: string): ModelChoice {
  const out: ModelChoice = {
    engine: a.engine,
    source: byRule(ruled) || ruled.source === "task" ? ruled.source : "agent",
    reason: withRule(`агент «${a.name}»: ${a.model ? `модель ${a.model}` : `модель движка ${a.engine} по умолчанию`}`, rule),
  };
  if (a.model) out.model = a.model;
  if (ruled.level) out.level = ruled.level;
  return out;
}

// Правила агента (решения lead до ответа владельца в SPR-5-SERVER-DECIDE_AGENT_RULES) — меняются здесь.

/** Движок агента важнее движка задачи. */
export const AGENT_ENGINE_WINS = true;
/** Модель агента важнее модели задачи. */
export const AGENT_MODEL_WINS = true;

/**
 * Движок и модель для агента: движок агента; модель агента, а нет её — модель задачи по правилу
 * `taskEngine` (если она для того же движка), иначе модель движка по умолчанию. `maxTurns` — как у задачи.
 */
export function agentEngine(task: Task, agent: Agent): EngineRun {
  if (AGENT_ENGINE_WINS && AGENT_MODEL_WINS) return engineOf(task, chooseModel(choiceInput(task, agent.engine, agent)));
  const te = taskEngine(task, agent.engine);
  const engine = AGENT_ENGINE_WINS ? agent.engine : te.engine;
  const taskModel = te.engine === engine ? te.model : undefined;
  const model = AGENT_MODEL_WINS ? agent.model || taskModel : taskModel || agent.model;
  const out: EngineRun = { engine, maxTurns: te.maxTurns };
  if (model) out.model = model;
  return out;
}
