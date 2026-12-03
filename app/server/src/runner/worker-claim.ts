import type { DatabaseSync } from "node:sqlite";
import type { Agent, Complexity, RoutingRules, Task } from "@sheberhana/shared";
import { budgetOver } from "../core/budget.ts";
import { BoardError } from "../core/errors.ts";
import { pickReview } from "../core/review.ts";
import { takeBlocker } from "../core/rules.ts";
import { getAgent, listActiveAgents } from "../db/agents.ts";
import { getProject } from "../db/projects.ts";
import { effectiveRouting, getProjectRouting, getRouting, routeHistory } from "../db/routing.ts";
import { usageSince } from "../db/runs.ts";
import { getTask, listTasks } from "../db/tasks.ts";
import { branchExists } from "../git/worktree.ts";
import { chooseModel } from "../routing/choose.ts";
import type { ModelChoice } from "../routing/choose.ts";
import { escalate, historyItems } from "../routing/escalate.ts";
import type { Escalation } from "../routing/escalate.ts";
import { engineBusy, engineHold, waitEngineFree } from "./capacity.ts";
import { fallbackConfigured } from "./fallback.ts";
import type { EngineHold } from "./capacity.ts";
import { engineInstalled, pickAgent, pickCandidates, pickHistory, pickLine } from "./pick-agent.ts";
import type { PickInput } from "./pick-agent.ts";
import type { WorkerCtx } from "./worker-context.ts";

// Что берёт исполнитель: выбор задачи (блокеры, лимиты движков, фильтр only), потолки агента, ожидание соседей, выбор модели и агента.

/** Движок, модель и потолок ходов одного запуска. */
export interface EngineRun {
  engine: string;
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
function choiceInput(task: Task, runnerEngine: string, agent?: Agent) {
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

/**
 * Выбор модели для агента, выбранного безымянному исполнителю: движок и модель агента.
 * Источник и уровень — как у выбора по правилам, если это правило: так повышение при неудачах
 * считает и эти запуски (в rotate следующий уровень даёт агента с моделью дороже); иначе — «agent».
 */
export function pickedChoice(ruled: ModelChoice, a: Agent): ModelChoice {
  const out: ModelChoice = {
    engine: a.engine,
    source: byRule(ruled) || ruled.source === "task" ? ruled.source : "agent",
    reason: `агент «${a.name}»: ${a.model ? `модель ${a.model}` : `модель движка ${a.engine} по умолчанию`}`,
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

/** Потолок агента: по его запускам во всех проектах с начала запуска. */
export function agentBudgetOver(db: DatabaseSync, agent: Agent, since: string): string | null {
  const limits: { usd?: number; tokens?: number } = {};
  if (agent.budget_usd !== undefined) limits.usd = agent.budget_usd;
  if (agent.budget_tokens !== undefined) limits.tokens = agent.budget_tokens;
  if (limits.usd === undefined && limits.tokens === undefined) return null;
  return budgetOver(usageSince(db, since, undefined, agent.id), limits, since);
}

/** Что агент берёт: исполнитель — только новые, проверяющий — только проверку. */
export function agentTakes(agent: Agent): { review: boolean; work: boolean } {
  return { review: agent.role === "reviewer", work: agent.role === "worker" };
}

/** Закреплённый движок с лимитом (без запасной цепочки) или задача, отложенная из-за лимита своего движка. */
function limitedTask(ctx: WorkerCtx, t: Task): boolean {
  if (t.engine && ctx.activeHit(t.engine) && !fallbackConfigured(ctx.db, ctx.pid)) return true;
  const e = ctx.deferred.get(t.id);
  return e !== undefined && ctx.activeHit(e) !== undefined;
}

// others_busy: задача в work, живой чужой проверяющий или живой сосед с задачей в руках.
// Сосед с задачей в руках ещё не закончил её обработку: задачу, закрытую без проверки, он переведёт
// в review только после конца запуска, а после слияния одобренной возьмёт на проверку нашу и может
// вернуть её — тогда переделку снова проверять нам. Уйти в эти окна — оставить задачу без проверяющего.
export function othersBusy(ctx: WorkerCtx): boolean {
  const { db, pid, name } = ctx;
  if (ctx.count("work") > 0) return true;
  const others = ctx.opts.peers().filter((p) => p.alive && p.name !== name);
  if (others.some((p) => !!p.task)) return true;
  const alive = new Set(others.map((p) => p.name));
  const inReview = listTasks(db, pid, { status: ["review"] });
  // моя задача ждёт проверяющего, а живой сосед сейчас лишь ждёт опроса: он её возьмёт, уходить рано
  if (others.length > 0 && inReview.some((t) => !t.reviewer && t.owner === name)) return true;
  return inReview.some((t) => !!t.reviewer && alive.has(t.reviewer));
}

/** peer_working: жив другой исполнитель, который сам не ждёт. */
export function peerWorking(ctx: WorkerCtx): boolean {
  return ctx.opts.peers().some((p) => p.name !== ctx.name && p.alive && !p.idle);
}

async function hasUnmergedDone(ctx: WorkerCtx): Promise<boolean> {
  for (const t of listTasks(ctx.db, ctx.pid, { status: ["done"] })) {
    if (!t.merged && (await branchExists(ctx.repo, `task/${t.id}`))) return true;
  }
  return false;
}

/** Свободных нет: ждать, только если чужая работа может что-то разблокировать. */
export async function waitForNew(ctx: WorkerCtx): Promise<boolean> {
  return ctx.count("new") > 0 && (ctx.count("work") > 0 || peerWorking(ctx) || (ctx.fresh().auto_merge && (await hasUnmergedDone(ctx))));
}

/** Причина выхода, когда брать нечего: из-за лимита движка или задач просто нет. */
export function noTasks(ctx: WorkerCtx): string {
  const { db, pid } = ctx;
  const waiting = [...ctx.deferred].filter(([id, e]) => getTask(db, pid, id)?.status === "new" && ctx.activeHit(e));
  const pinned = listTasks(db, pid, { status: ["new"] }).filter((t) => t.engine && ctx.activeHit(t.engine));
  if (waiting.length === 0 && pinned.length === 0) return "задач больше нет, выхожу";
  return `лимит движка: ${ctx.lastLimit || "задачи ждут сброса лимита"}. Задач на других движках нет, останавливаюсь.`;
}

/** Взятая задача и занятая под неё сессия движка (предел engine_concurrency). */
export interface Claim extends EngineHold {
  task: Task;
}

/** Откуда выбор движка берёт сведения без исполнителя (автозапуск) или из исполнителя. */
export interface EngineSource {
  db: DatabaseSync;
  pid: number;
  /** Движок исполнителя по умолчанию (у безымянного — claude). */
  runnerEngine: string;
  agent?: Agent;
  /** Установлен ли движок — для агента другого движка; неизвестно — считается установленным. */
  installed?(engine: string): boolean;
  /** Действующий лимит движка до этого момента. */
  limitUntil?(engine: string): string | undefined;
}

/** Пробы движков агентов — тем же engineInstalled, что у pickFor: выбор задачи и запуск видят одно «установлен». */
async function probeAgentEngines(ctx: WorkerCtx): Promise<void> {
  for (const e of new Set(listActiveAgents(ctx.db).map((a) => a.engine))) await engineInstalled(ctx.opts.engines, e, ctx.probes);
}

function sourceOf(ctx: WorkerCtx): EngineSource {
  return {
    db: ctx.db,
    pid: ctx.pid,
    runnerEngine: ctx.opts.engine,
    ...(ctx.agent ? { agent: ctx.agent } : {}),
    installed: (e) => ctx.probes.get(e) ?? Object.hasOwn(ctx.opts.engines, e),
    limitUntil: (e) => ctx.activeHit(e)?.until,
  };
}

function pickTaskOf(fresh: Task): PickInput["task"] {
  const t: PickInput["task"] = { area: fresh.area };
  if (fresh.complexity) t.complexity = fresh.complexity;
  if (fresh.engine) t.engine = fresh.engine;
  if (fresh.model) t.model = fresh.model;
  return t;
}

/** Основной движок задачи: по правилам, а у возврата PR — движок прежнего агента (его продолжает pickFor). */
export function primaryEngine(s: EngineSource, task: Task): { engine: string; choice: ModelChoice; esc: Escalation } {
  const { choice, esc } = chooseFor(s, task);
  const prev = !s.agent && task.pr_return_owner ? prReturnAgent(s.db, s.pid, task) : undefined;
  return { engine: prev ? agentEngine(task, prev).engine : choice.engine, choice, esc };
}

/**
 * Движок, на котором задачу можно начать сейчас: по правилам (задача, агент, правило сложности); основной у предела
 * engine_concurrency — движок агента другого движка (выбор агента проекта, только свободные движки). null — заняты все.
 */
export function startableEngine(s: EngineSource, task: Task): string | null {
  const { db, pid } = s;
  const { engine, choice, esc } = primaryEngine(s, task);
  if (!engineBusy(db, engine)) return engine;
  if (s.agent || task.pr_return_owner) return null;
  const proj = getProject(db, pid);
  if (!proj || (proj.agent_pick ?? "off") === "off") return null;
  const fresh = getTask(db, pid, task.id) ?? task;
  const agents = pickCandidates(db, (e) => s.installed?.(e) ?? true, (e) => s.limitUntil?.(e)).filter((c) => !engineBusy(db, c.agent.engine));
  const r = pickAgent({
    kind: "worker",
    task: pickTaskOf(fresh),
    project: proj,
    agents,
    ruled: { engine: choice.engine, ...(choice.model ? { model: choice.model } : {}), level: esc.level, base: fresh.complexity ?? "normal" },
    history: pickHistory(db, "worker"),
  });
  return r.agent?.agent.engine ?? null;
}

/**
 * Следующая задача как board.next, но без задач на движке с действующим лимитом и без задач, чьи движки заняты
 * до предела engine_concurrency (остаются в new). После проб — выбор и занятие сессии в одном такте, без await.
 */
export async function nextTask(ctx: WorkerCtx, only: (task: Task) => boolean = () => true): Promise<Claim | null> {
  await probeAgentEngines(ctx);
  const src = sourceOf(ctx);
  const engines = new Map<string, string>();
  const task = takeOnlyNew(ctx, (t) => {
    if (!only(t) || limitedTask(ctx, t)) return false;
    const e = startableEngine(src, t);
    if (e) engines.set(t.id, e);
    return e !== null;
  });
  return task ? Object.assign(engineHold(engines.get(task.id)!), { task }) : null;
}

/** Причина ожидания: первая доступная задача, которую держат только занятые движки; null — таких нет. */
export function engineBlocked(ctx: WorkerCtx, only: (task: Task) => boolean = () => true): string | null {
  const { db, pid, area } = ctx;
  const src = sourceOf(ctx);
  const all = listTasks(db, pid);
  const open = all.filter((t) => t.status === "new" && (!area || t.area === area) && only(t) && !limitedTask(ctx, t)).sort(byKey);
  for (const t of open) {
    if (takeBlocker(t, all) !== null) continue;
    if (startableEngine(src, t) !== null) return null;
    const why = engineBusy(db, primaryEngine(src, t).engine);
    if (why) return why;
  }
  return null;
}

/**
 * Брать нечего только из-за занятых движков: исполнитель не выходит и ничего не захватывает, а ждёт освобождения
 * сессии (событие) или опроса раз в 30 с; причина видна в GET /api/runners. true — подождал, выбрать заново.
 */
export async function engineWait(ctx: WorkerCtx, only?: (task: Task) => boolean): Promise<boolean> {
  await probeAgentEngines(ctx);
  const why = engineBlocked(ctx, only);
  if (!why) return false;
  ctx.setIdle(true);
  ctx.opts.setWaiting?.(why);
  await waitEngineFree(ctx.signal);
  ctx.opts.setWaiting?.(null);
  return true;
}

/** Вернуть задачу в new из-за лимита движка и отложить её; исполнитель берёт следующую. */
export function deferForLimit(ctx: WorkerCtx, id: string, engine: string, why: string): void {
  if (getTask(ctx.db, ctx.pid, id)?.status === "work") ctx.board.release(ctx.pid, id, why);
  ctx.deferred.set(id, engine);
  ctx.lastLimit = why;
  ctx.opts.log(`${id}: ${why}; беру другие задачи`);
}

// порядок как в pickNext: "${priority} ${id}"
function byKey(a: Task, b: Task): number {
  const x = `${a.priority} ${a.id}`;
  const y = `${b.priority} ${b.id}`;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Разрешённая новая задача по правилам pickNext; успели забрать (BoardError) — выбрать заново. */
export function takeOnlyNew(ctx: WorkerCtx, only: (task: Task) => boolean): Task | null {
  const { db, board, pid, name, area } = ctx;
  const tried = new Set<string>();
  for (;;) {
    const all = listTasks(db, pid);
    const t = all
      .filter((x) => x.status === "new" && !tried.has(x.id) && (!area || x.area === area) && only(x))
      .sort(byKey)
      .find((x) => takeBlocker(x, all) === null);
    if (!t) return null;
    tried.add(t.id);
    try {
      return board.take(pid, t.id, name);
    } catch (e) {
      if (!(e instanceof BoardError)) throw e;
    }
  }
}

/** Разрешённая задача на проверке (не своя); успели забрать (BoardError) — выбрать заново. */
export function takeOnlyReview(ctx: WorkerCtx, only: (task: Task) => boolean): Task | null {
  const { db, board, pid, name, area } = ctx;
  const tried = new Set<string>();
  for (;;) {
    const review = listTasks(db, pid, { status: ["review"] }).filter((x) => !tried.has(x.id) && only(x));
    const t = pickReview(review, name, area);
    if (!t) return null;
    tried.add(t.id);
    try {
      return board.reviewTake(pid, name, { id: t.id });
    } catch (e) {
      if (!(e instanceof BoardError)) throw e;
    }
  }
}

/**
 * Модель запуска: свежая задача из базы → правила проекта и общие → уровень с учётом повышения
 * по истории задачи → chooseModel (агент → задача → правило проекта → общее правило → движок по умолчанию).
 */
export function choose(ctx: WorkerCtx, task: Task): { choice: ModelChoice; esc: Escalation } {
  return chooseFor(sourceOf(ctx), task);
}

/** Как choose, но без исполнителя: база, проект, движок по умолчанию и агент — из `s`. */
export function chooseFor(s: EngineSource, task: Task): { choice: ModelChoice; esc: Escalation } {
  const { db, pid } = s;
  const fresh = getTask(db, pid, task.id) ?? task;
  const global = getRouting(db);
  const own = getProjectRouting(db, pid);
  const eff = effectiveRouting(global, own);
  const input = choiceInput(fresh, s.runnerEngine, s.agent);
  const esc = escalate(input.base, historyItems(routeHistory(db, pid, fresh.id)), eff.escalate_after);
  const choice = chooseModel({
    ...input,
    level: esc.level,
    project: own.rules,
    global: global.rules,
    area: fresh.area,
    projectByArea: own.by_area,
    globalByArea: global.by_area,
  });
  return { choice, esc };
}

/** Агент прежнего рабочего запуска задачи — его продолжает возврат PR; нет — undefined. */
function prReturnAgent(db: DatabaseSync, pid: number, task: Task): Agent | undefined {
  const last = db.prepare("SELECT agent_id FROM runs WHERE project_id = ? AND task_id = ? AND role = 'worker' ORDER BY id DESC LIMIT 1").get(pid, task.id);
  const agent = last?.agent_id ? getAgent(db, Number(last.agent_id)) : undefined;
  return agent && agent.archived_at === undefined ? agent : undefined; // архивный задачу не продолжает
}

/**
 * Агент для безымянного исполнителя (настройка проекта agent_pick): режим выключен, исполнитель сам агент
 * или подходящего нет — undefined. Выбор пишется в журнал задачи и в лог исполнителя.
 */
export async function pickFor(
  ctx: WorkerCtx,
  kind: "worker" | "reviewer",
  task: Task,
  ruled: ModelChoice,
  level: Complexity,
  /** Движок, чья сессия уже занята под задачу: прочие движки у предела engine_concurrency пропускаются. */
  held?: string,
): Promise<Agent | undefined> {
  const { db, board, pid, opts } = ctx;
  if (ctx.agent) return undefined;
  // Возврат PR продолжает тот же агент, даже если в проекте включена ротация ролей.
  if (kind === "worker" && task.pr_return_owner) return prReturnAgent(db, pid, task);
  const proj = getProject(db, pid) ?? ctx.project;
  if ((proj.agent_pick ?? "off") === "off") return undefined;
  const fresh = getTask(db, pid, task.id) ?? task;
  await probeAgentEngines(ctx);
  const all = pickCandidates(db, (e) => ctx.probes.get(e) ?? false, (e) => ctx.activeHit(e)?.until);
  const busy = held === undefined ? [] : [...new Set(all.map((c) => c.agent.engine))].filter((e) => e !== held && engineBusy(db, e));
  const r = pickAgent({
    kind,
    task: pickTaskOf(fresh),
    project: proj,
    agents: all.filter((c) => !busy.includes(c.agent.engine)),
    ruled: { engine: ruled.engine, ...(ruled.model ? { model: ruled.model } : {}), level, base: fresh.complexity ?? "normal" },
    history: pickHistory(db, kind),
  });
  const line = pickLine(r) + busy.map((e) => `; ${e} — все сессии заняты (engine_concurrency), пропущен`).join("");
  board.note(pid, task.id, "sheber", line);
  opts.log(`${task.id}: ${line}`);
  return r.agent?.agent;
}
