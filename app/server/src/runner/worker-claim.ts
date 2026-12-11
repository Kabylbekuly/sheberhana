import type { DatabaseSync } from "node:sqlite";
import type { Agent, Complexity, Task } from "@sheberhana/shared";
import { budgetOver } from "../core/budget.ts";
import { BoardError } from "../core/errors.ts";
import { pickReview } from "../core/review.ts";
import { takeBlocker } from "../core/rules.ts";
import { getAgent, listActiveAgents, listModels } from "../db/agents.ts";
import { getProject } from "../db/projects.ts";
import { effectiveRouting, getProjectRouting, getRouting, routeHistory, withAreaDefaults } from "../db/routing.ts";
import { usageSince } from "../db/runs.ts";
import { getTask, listTasks, updateTask } from "../db/tasks.ts";
import { branchExists } from "../git/worktree.ts";
import { chooseModel } from "../routing/choose.ts";
import { estimateComplexity } from "../routing/estimate.ts";
import type { ModelChoice } from "../routing/choose.ts";
import { escalate, historyItems } from "../routing/escalate.ts";
import type { Escalation } from "../routing/escalate.ts";
import { engineBusy, engineHold, waitEngineFree } from "./capacity.ts";
import { fallbackConfigured } from "./fallback.ts";
import type { EngineHold } from "./capacity.ts";
import { getPlanThreshold } from "../quota/plan-usage.ts";
import { enginePlanPct, runAccountId } from "./account-select.ts";
import { engineInstalled, engineLoadShare, pickAgent, pickCandidates, pickHistory, pickLine, rememberPick } from "./pick-agent.ts";
import type { PickInput } from "./pick-agent.ts";
import { failSafeChoice } from "./pick-fail-rule.ts";
import type { WorkerCtx } from "./worker-context.ts";
import { agentEngine, choiceInput } from "./worker-engine.ts";
import type { EngineRun } from "./worker-engine.ts";

export { AGENT_ENGINE_WINS, AGENT_MODEL_WINS, agentEngine, byRule, engineOf, pickedChoice, taskEngine, withRule } from "./worker-engine.ts";
export type { EngineRun } from "./worker-engine.ts";

// Что берёт исполнитель: выбор задачи (блокеры, лимиты движков, фильтр only), потолки агента, ожидание соседей, выбор модели и агента.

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
  // один исчерпанный аккаунт не блокирует движок: activeHit видит отказ, только когда свободных аккаунтов нет
  if (t.engine && ctx.activeHit(t.engine, t.model) && !fallbackConfigured(ctx.db, ctx.pid)) return true;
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

/**
 * Запуск с выбранным свободным аккаунтом (не default): движок и модель те же. Свободного нет или выбран default —
 * запуск как был. Интеграция перепроверит выбор прямо перед стартом.
 */
export function withAccount(db: DatabaseSync, run: EngineRun, tried?: ReadonlySet<string>): EngineRun {
  const accountId = runAccountId(db, run.engine, run.model, tried);
  return accountId ? { ...run, accountId } : run;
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
  limitUntil?(engine: string, model?: string): string | undefined;
  /** Заметка в журнал задачи (оценка сложности); нет — оценка только сохраняется. */
  note?(taskId: string, text: string): void;
}

/**
 * Свежая задача с обязательной сложностью: если её нет — оценивается по данным задачи и сохраняется
 * (с пометкой complexity_auto и заметкой). Заданная сложность не меняется.
 */
export function ensureComplexity(s: EngineSource, task: Task): Task {
  const fresh = getTask(s.db, s.pid, task.id) ?? task;
  if (fresh.complexity) return fresh;
  const row = s.db.prepare("SELECT body FROM tasks WHERE project_id = ? AND id = ?").get(s.pid, fresh.id);
  const body = typeof row?.body === "string" ? row.body : "";
  const est = estimateComplexity({ title: fresh.title, body, scope: fresh.scope, depends_on: fresh.depends_on });
  const saved = updateTask(s.db, s.pid, fresh.id, { complexity: est.level, complexity_auto: true });
  s.note?.(fresh.id, `сложность оценена автоматически: ${est.reason}`);
  return saved;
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
    limitUntil: (e, m) => ctx.activeHit(e, m)?.until,
    note: (id, text) => void ctx.board.note(ctx.pid, id, "sheber", text),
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
  const fresh = ensureComplexity(s, task);
  const agents = pickCandidates(
    db,
    (e) => s.installed?.(e) ?? true,
    (e, m) => s.limitUntil?.(e, m),
    (e) => engineLoadShare(db, e),
    (e, m) => enginePlanPct(db, e, m),
    (e, m) => runAccountId(db, e, m),
  ).filter(
    (c) => !engineBusy(db, c.agent.engine),
  );
  const r = pickAgent({
    kind: "worker",
    task: pickTaskOf(fresh),
    project: proj,
    agents,
    ruled: { engine: choice.engine, ...(choice.model ? { model: choice.model } : {}), level: esc.level, base: fresh.complexity ?? "normal" },
    history: pickHistory(db, "worker"),
    plan_threshold: getPlanThreshold(db),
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
  const fresh = ensureComplexity(s, task);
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
    globalByArea: withAreaDefaults(global.by_area),
    catalog: listModels(db),
  });
  // пара правил сложности отключена правилом сбоев — запуск на запасной паре (pick-fail-rule.ts)
  return { choice: failSafeChoice(db, choice, fresh.status, (e) => s.installed?.(e) ?? true), esc };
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
  /** Сюда кладётся строка правила сбоев (пропуск пар, проба) — для model_reason запуска. */
  out?: { rule?: string },
): Promise<Agent | undefined> {
  const { db, board, pid, opts } = ctx;
  if (ctx.agent) return undefined;
  // Возврат PR продолжает тот же агент, даже если в проекте включена ротация ролей.
  if (kind === "worker" && task.pr_return_owner) return prReturnAgent(db, pid, task);
  const proj = getProject(db, pid) ?? ctx.project;
  if ((proj.agent_pick ?? "off") === "off") return undefined;
  const fresh = ensureComplexity(sourceOf(ctx), task);
  await probeAgentEngines(ctx);
  // загрузка движка — без сессии, уже занятой под эту задачу
  const load = (e: string) => engineLoadShare(db, e, e === held ? 1 : 0);
  // лимит подписки по данным провайдера (claude /usage, журнал codex): выше порога — агент пропускается
  const all = pickCandidates(db, (e) => ctx.probes.get(e) ?? false, (e, m) => ctx.activeHit(e, m)?.until, load, (e, m) => enginePlanPct(db, e, m), (e, m) => runAccountId(db, e, m));
  const busy = held === undefined ? [] : [...new Set(all.map((c) => c.agent.engine))].filter((e) => e !== held && engineBusy(db, e));
  const r = pickAgent({
    kind,
    task: pickTaskOf(fresh),
    project: proj,
    agents: all.filter((c) => !busy.includes(c.agent.engine)),
    ruled: { engine: ruled.engine, ...(ruled.model ? { model: ruled.model } : {}), level, base: fresh.complexity ?? "normal" },
    history: pickHistory(db, kind),
    plan_threshold: getPlanThreshold(db),
  });
  // сразу, до await: соседний выбор увидит его до записи запуска
  if (r.agent) rememberPick(db, kind, { agent_id: r.agent.agent.id, complexity: fresh.complexity, project_id: pid, task_id: task.id });
  const loads = [...new Map(all.filter((c) => c.installed && (c.load ?? 0) > 0).map((c) => [c.agent.engine, c.load!])).entries()];
  const line =
    pickLine(r) +
    busy.map((e) => `; ${e} — все сессии заняты (engine_concurrency), пропущен`).join("") +
    (loads.length > 0 ? `; загрузка: ${loads.map(([e, l]) => `${e} ${Math.round(l * 100)}%`).join(", ")}` : "");
  if (out && r.rule) out.rule = r.rule;
  board.note(pid, task.id, "sheber", line);
  opts.log(`${task.id}: ${line}`);
  return r.agent?.agent;
}
