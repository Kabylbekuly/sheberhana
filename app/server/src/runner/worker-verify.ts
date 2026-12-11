import type { Task } from "@sheberhana/shared";
import { listActiveAgents, listModels } from "../db/agents.ts";
import { getTask, listEvents, listTasks } from "../db/tasks.ts";
import { ensureReviewWorktree } from "../git/worktree.ts";
import { UNVERIFIED, needsVerifier, verifyRoundDone } from "../core/verify-agent.ts";
import { engineBusy, holdEngine } from "./capacity.ts";
import { engineInstalled, engineLoadShare, pickCandidates, pickLabel, pickVerifier } from "./pick-agent.ts";
import { waitScreenshots } from "./screenshots.ts";
import { choose } from "./worker-claim.ts";
import { STOPPED, Stop } from "./worker-context.ts";
import type { WorkerCtx } from "./worker-context.ts";
import { agentEngine, pickedChoice } from "./worker-engine.ts";
import type { EngineRun } from "./worker-engine.ts";
import { launchRotating } from "./account-retry.ts";
import { charge, limitHit } from "./worker-execute.ts";

// Галочка «Проверка другим агентом» (core/verify-agent.ts): закрытую задачу один раз проверяет агент-проверяющий
// на другом движке или модели, тем же путём, что и проверка проекта (launch с ролью reviewer, approve/reject).
// Ровно один круг: возврат — исполнителю, после исправления задача идёт на слияние без второго круга.
// Проверяющий упал, не вынес решения или его нет — задача идёт на слияние с заметкой «не проверена», без паузы.

/** Имя проверяющего в журнале и в командах approve/reject: не совпадает с автором задачи. */
export const verifierName = (ctx: WorkerCtx): string => `${ctx.name}-verify`;

/** Закрытая задача ждёт проверки другим агентом от этого исполнителя (автора). */
export function verifyDue(ctx: WorkerCtx, t: Task | undefined): t is Task {
  if (!t || !needsVerifier(t) || t.owner !== ctx.name || t.lenses_pending || t.reviewer) return false;
  return t.status === "done" || t.status === "review";
}

/**
 * Проверка другим агентом закрытой задачи id; exec — движок и модель исполнителя. На выходе задача в done
 * (одобрена или «не проверена» — дальше слияние), в new (возвращена исполнителю) или в review без проверяющего
 * (исполнителя остановили — бросается Stop, проверку подберёт verifyOrphan).
 */
export async function verifyClosed(ctx: WorkerCtx, id: string, exec: { engine: string; model?: string }): Promise<void> {
  const { db, board, pid, opts } = ctx;
  const task = getTask(db, pid, id);
  if (!task) return;
  if (verifyRoundDone(listEvents(db, pid, id))) {
    const why = "проверка другим агентом: круг уже пройден, второго круга нет — задача идёт на слияние; замечания проверяющего — в задаче";
    if (task.status === "review") board.verifySkip(pid, id, why);
    else board.note(pid, id, "sheber", why);
    opts.log(`${id}: круг проверки уже пройден — на слияние`);
    return;
  }
  const skip = (why: string) => {
    board.verifySkip(pid, id, `${UNVERIFIED}: ${why}`);
    opts.log(`${id} → слияние, не проверена (${why})`);
  };

  for (const e of new Set(listActiveAgents(db).map((a) => a.engine))) await engineInstalled(opts.engines, e, ctx.probes);
  const all = pickCandidates(db, (e) => (ctx.probes.get(e) ?? false) && !engineBusy(db, e), (e) => ctx.activeHit(e)?.until, (e) => engineLoadShare(db, e));
  const pick = pickVerifier(all, exec, listModels(db));
  if (!pick.agent) return skip(`нет свободного другого агента-проверяющего — ${pick.reason}`);
  const agent = pick.agent.agent;
  const te: EngineRun = agentEngine(task, agent);
  const adapter = opts.engines[te.engine];
  if (!adapter) return skip(`нет движка ${te.engine} у проверяющего ${agent.name}`);

  const name = verifierName(ctx);
  const label = `${pickLabel(pick.agent)} (${agent.name}) — ${pick.reason}`;
  try {
    board.verifyTake(pid, id, name, label);
  } catch (e) {
    opts.log(`${id}: проверку другим агентом не начать: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  opts.log(`${id} → проверка другим агентом: ${label}`);
  // контекст проверяющего: своё имя (approve/reject, журнал, запуск), остальное — исполнителя
  const vctx: WorkerCtx = { ...ctx, name };
  const mine = () => {
    const t = getTask(db, pid, id);
    return t?.status === "review" && t.reviewer === name;
  };

  let wt: string;
  try {
    wt = await ensureReviewWorktree(ctx.repo, id);
  } catch (e) {
    return skip(`рабочая копия проверки: ${e instanceof Error ? e.message : String(e)}`);
  }
  await waitScreenshots(pid, id);
  const choice = pickedChoice(choose(ctx, task).choice, agent);
  const release = holdEngine(te.engine);
  let res;
  try {
    res = await launchRotating(vctx, "reviewer", getTask(db, pid, id) ?? task, wt, te, choice, adapter, ctx.fresh(), agent).finally(release);
  } catch (e) {
    if (ctx.signal.aborted) return orphan(ctx, id, name);
    return skip(`проверяющий ${agent.name} упал: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (ctx.signal.aborted) return orphan(ctx, id, name);
  const limit = limitHit(vctx, te.engine, res, id);
  charge(vctx, id, "reviewer", te.engine, res);
  const cur = getTask(db, pid, id);
  if (mine()) {
    const why = limit
      ? `лимит движка проверяющего ${agent.name}: ${limit}`
      : res.exitCode !== 0 && !res.usage
        ? `проверяющий ${agent.name} не запустился (код ${res.exitCode})`
        : `проверяющий ${agent.name} не вынес решения`;
    return skip(why);
  }
  if (cur?.status === "done") opts.log(`${id} — одобрена другим агентом`);
  else if (cur?.status === "new") opts.log(`${id} — возвращена исполнителю с замечаниями (один круг)`);
}

/** Исполнителя остановили посреди проверки: снять проверяющего, задача остаётся в review до verifyOrphan. */
function orphan(ctx: WorkerCtx, id: string, name: string): never {
  ctx.board.reap(ctx.pid, (agent, t) => (t.id === id && t.status === "review" && agent === name ? `исполнитель ${ctx.name} остановлен` : null));
  throw new Stop(STOPPED);
}

/**
 * Задача с галочкой в review без проверяющего (проверку прервали остановкой или перезапуском сервиса):
 * проверить её этим исполнителем. Движок исполнителя — по последнему рабочему запуску. Взял — true.
 */
export async function verifyOrphan(ctx: WorkerCtx): Promise<boolean> {
  const { db, pid, area, opts } = ctx;
  const busy = new Set(opts.peers().filter((p) => p.alive && p.task).map((p) => p.task!));
  const t = listTasks(db, pid, { status: ["review"] }).find(
    (x) =>
      needsVerifier(x) && !x.reviewer && !x.lenses_pending && (!area || x.area === area) && !busy.has(x.id) &&
      !verifyRoundDone(listEvents(db, pid, x.id)),
  );
  if (!t) return false;
  const row = db
    .prepare("SELECT engine, model FROM runs WHERE project_id = ? AND task_id = ? AND role = 'worker' ORDER BY id DESC LIMIT 1")
    .get(pid, t.id) as { engine?: string; model?: string | null } | undefined;
  const exec = { engine: row?.engine ?? opts.engine, ...(row?.model ? { model: row.model } : {}) };
  ctx.setIdle(false);
  ctx.setTask(t.id);
  try {
    await verifyClosed(ctx, t.id, exec);
  } finally {
    ctx.setTask(null);
  }
  if (getTask(db, pid, t.id)?.status === "done") await opts.onDone?.(t.id);
  return true;
}
