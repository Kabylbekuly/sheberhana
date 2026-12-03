import type { DatabaseSync } from "node:sqlite";
import { AUTOPILOT_WHO } from "@sheberhana/shared";
import type { AutopilotActionKind, AutopilotDecision, MergeResult, Task } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { nowMinute, nowSecond } from "../core/time.ts";
import { getQuestion } from "../db/kb.ts";
import { getPlan, updatePlan } from "../db/plans.ts";
import { getTask, updateTaskIf } from "../db/tasks.ts";
import { withTx } from "../db/tx.ts";
import { answerQuestion } from "../kb/questions.ts";
import type { KbAuthor } from "../kb/pages.ts";
import type { Swarm } from "../runner/swarm.ts";
import { approvePlan, isSwarmPlan } from "../planning/view.ts";
import { withSwarmFields } from "../planning/swarm-store.ts";

// Автопилот делает то же, что кнопки владельца: отвечает на вопрос базы выбором техлида, утверждает план,
// одобряет и вливает задачу. Ответ и утверждение плана можно отменить (undoSimple), влитое — нет.

export interface ActSimpleDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  mergeQueue: { mergeOne(projectId: number, id: string, automatic?: boolean): Promise<MergeResult> };
  swarm?: Pick<Swarm, "start">;
}

export const SIMPLE_ACTIONS = ["answer_kb_question", "approve_plan", "merge", "approve_merge"] as const satisfies readonly AutopilotActionKind[];

export const AUTOPILOT_KB_AUTHOR: KbAuthor = { kind: "agent", name: AUTOPILOT_WHO };

export type SimpleUndo = { question_id: number } | { plan_id: number; published: string[] };

type Result = { text: string; undo: SimpleUndo | null };

function answerKb(deps: ActSimpleDeps, d: AutopilotDecision): Result {
  const pid = d.project_id;
  if (d.question_id === undefined) throw new BoardError("bad_request", "в решении нет question_id");
  const q = answerQuestion(deps.db, pid, d.question_id, d.answer ?? "", AUTOPILOT_KB_AUTHOR);
  deps.bus.emit({ type: "kb.changed", project_id: pid, page_id: null });
  return { text: `автопилот ответил на вопрос №${q.id}: ${q.answer} — ${d.reason}`, undo: { question_id: q.id } };
}

function approve(deps: ActSimpleDeps, d: AutopilotDecision): Result {
  const { db, board } = deps;
  const pid = d.project_id;
  if (d.plan_id === undefined) throw new BoardError("bad_request", "в решении нет plan_id");
  const plan = getPlan(db, d.plan_id);
  if (!plan || plan.project_id !== pid) throw new BoardError("not_found", `План ${d.plan_id} не найден`);
  const res = approvePlan(deps, plan);
  if (res.plan.status === "approved" && isSwarmPlan(db, res.plan) && deps.swarm) {
    try {
      deps.swarm.start(res.plan);
    } catch (e) {
      // рой не запустился — утверждение откатываем, чтобы не остался план без записи для «Отменить»
      // если рой успел взять задачу, откат откажет — тогда наружу всё равно исходная ошибка запуска
      try {
        revertPlan(deps, pid, plan.id, res.published, `автопилот: рой плана №${plan.id} не запустился — утверждение отменено`);
      } catch {
        // план остаётся утверждённым: задачи уже в работе
      }
      throw e;
    }
  }
  for (const id of res.published) board.note(pid, id, AUTOPILOT_WHO, `план №${plan.id} утверждён автопилотом: ${d.reason}`);
  const left = res.left.length > 0 ? `; оставлены черновиками: ${res.left.map((l) => l.id).join(", ")}` : "";
  const text = `автопилот утвердил план №${plan.id}, опубликовано задач: ${res.published.length}${left} — ${d.reason}`;
  return { text, undo: { plan_id: plan.id, published: res.published } };
}

async function merge(deps: ActSimpleDeps, d: AutopilotDecision): Promise<Result> {
  const { board, mergeQueue } = deps;
  const pid = d.project_id;
  const id = d.task_id;
  if (!id) throw new BoardError("bad_request", "в решении нет task_id");
  let approved: { reviewer: string } | null = null;
  if (d.action === "approve_merge") {
    // mergeOne вливает только done, поэтому одобрение первым; правило проверки не обходим:
    // чужой проверяющий или идущие линзы — отказ approve
    const before = getTask(deps.db, pid, id);
    board.approve(pid, id, AUTOPILOT_WHO, `автопилот: ${d.reason}`);
    approved = { reviewer: before?.reviewer ?? "" };
  }
  let res: MergeResult;
  try {
    res = await mergeQueue.mergeOne(pid, id, true);
  } catch (e) {
    if (approved) unapprove(deps, pid, id, approved.reviewer, e instanceof Error ? e.message : String(e));
    throw e;
  }
  if (res.result !== "merged") {
    if (approved) unapprove(deps, pid, id, approved.reviewer, res.message);
    throw new BoardError("conflict", res.message);
  }
  const text = `автопилот: ${d.action === "approve_merge" ? "одобрена и влита" : "влита"}${res.sha ? ` (${res.sha.slice(0, 7)})` : ""} — ${d.reason}`;
  board.note(pid, id, AUTOPILOT_WHO, text);
  return { text, undo: null };
}

/** Слияние после одобрения автопилота не прошло: задача обратно в review с прежним проверяющим. */
function unapprove(deps: ActSimpleDeps, pid: number, id: string, reviewer: string, why: string): void {
  const cur = getTask(deps.db, pid, id);
  // задачу успели передвинуть или влить — не трогаем
  if (!cur || cur.status !== "done" || cur.merged) return;
  deps.board.note(pid, id, AUTOPILOT_WHO, `автопилот: слияние не прошло — одобрение отменено, задача снова на проверке: ${why}`);
  const back = updateTaskIf(deps.db, pid, id, ["done"], { status: "review", reviewer, updated: nowMinute() });
  if (back) deps.bus.emit({ type: "task.changed", project_id: pid, task: back });
}

/** Исполнить простое решение; ошибка — BoardError. undo — данные для «Отменить» или null. */
export async function actSimple(deps: ActSimpleDeps, decision: AutopilotDecision): Promise<{ text: string; undo: unknown | null }> {
  switch (decision.action) {
    case "answer_kb_question":
      return answerKb(deps, decision);
    case "approve_plan":
      return approve(deps, decision);
    case "merge":
    case "approve_merge":
      return merge(deps, decision);
    default:
      throw new BoardError("bad_request", `${decision.action} — не простое действие автопилота`);
  }
}

function undoQuestion(deps: Pick<ActSimpleDeps, "db" | "bus">, pid: number, id: number): { text: string } {
  const q = getQuestion(deps.db, id);
  if (!q || q.project_id !== pid) throw new BoardError("not_found", `Вопрос ${id} не найден`);
  if (q.status !== "answered" || q.answered_by !== AUTOPILOT_WHO) {
    throw new BoardError("conflict", `вопрос №${id} уже ${q.status === "answered" ? `переответил ${q.answered_by}` : "открыт"} — отменить нельзя`);
  }
  deps.db.prepare("UPDATE kb_questions SET status = 'open', answer = '', answered_by = NULL, answered = NULL WHERE id = ?").run(id);
  deps.bus.emit({ type: "kb.changed", project_id: pid, page_id: null });
  return { text: `автопилот: ответ на вопрос №${id} отменён владельцем, вопрос снова открыт` };
}

function undoPlan(deps: Pick<ActSimpleDeps, "db" | "board" | "bus">, pid: number, planId: number, published: string[]): { text: string } {
  const plan = getPlan(deps.db, planId);
  if (!plan || plan.project_id !== pid) throw new BoardError("not_found", `План ${planId} не найден`);
  const text = `автопилот: утверждение плана №${planId} отменено владельцем`;
  revertPlan(deps, pid, planId, published, text);
  return { text };
}

/** Опубликованные задачи плана обратно в draft, план в ready; задача уже взята — conflict без изменений. */
function revertPlan(deps: Pick<ActSimpleDeps, "db" | "board" | "bus">, pid: number, planId: number, published: string[], text: string): void {
  const { db, board, bus } = deps;
  const tasks: Task[] = [];
  for (const id of published) {
    const t = getTask(db, pid, id);
    if (!t || t.status !== "new" || t.owner) throw new BoardError("conflict", "задачи плана уже взяты — отменить нельзя");
    tasks.push(t);
  }
  // заметка до возврата в черновик: последним событием задачи остаётся её состояние
  for (const t of tasks) board.note(pid, t.id, AUTOPILOT_WHO, text);
  const time = nowSecond();
  const { moved, next } = withTx(db, () => {
    const moved = tasks.map((t) => {
      const back = updateTaskIf(db, pid, t.id, ["new"], { status: "draft", updated: nowMinute() });
      if (!back) throw new BoardError("conflict", "задачи плана уже взяты — отменить нельзя");
      return back;
    });
    // повторное утверждение снова отметит начало роя
    db.prepare("UPDATE plans SET approved_at = NULL WHERE id = ?").run(planId);
    const next = withSwarmFields(db, updatePlan(db, planId, { status: "ready", updated: time }));
    return { moved, next };
  });
  for (const t of moved) bus.emit({ type: "task.changed", project_id: pid, task: t });
  bus.emit({ type: "plan.changed", project_id: pid, plan: next });
}

function parseUndo(u: unknown): SimpleUndo {
  const o = u as Record<string, unknown> | null;
  if (o && typeof o === "object") {
    if (typeof o.question_id === "number") return { question_id: o.question_id };
    if (typeof o.plan_id === "number" && Array.isArray(o.published) && o.published.every((x) => typeof x === "string")) {
      return { plan_id: o.plan_id, published: o.published as string[] };
    }
  }
  throw new BoardError("bad_request", "нет данных для отмены");
}

/** Отмена ответа на вопрос базы или утверждения плана; влитие не отменяется. */
export function undoSimple(
  deps: Pick<ActSimpleDeps, "db" | "board" | "bus">,
  action: { project_id: number; action: AutopilotActionKind; undo: unknown },
): { text: string } {
  if (action.action !== "answer_kb_question" && action.action !== "approve_plan") {
    throw new BoardError("bad_request", `${action.action} не отменяется`);
  }
  const u = parseUndo(action.undo);
  if (action.action === "answer_kb_question") {
    if (!("question_id" in u)) throw new BoardError("bad_request", "нет данных для отмены");
    return undoQuestion(deps, action.project_id, u.question_id);
  }
  if (!("plan_id" in u)) throw new BoardError("bad_request", "нет данных для отмены");
  return undoPlan(deps, action.project_id, u.plan_id, u.published);
}
