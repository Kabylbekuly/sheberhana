import type { DatabaseSync } from "node:sqlite";
import { AUTOPILOT_WHO } from "@sheberhana/shared";
import type { AutopilotDecision } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import { BoardError } from "../core/errors.ts";
import { isMerged } from "../core/rules.ts";
import { addOwnerTodo, removeOwnerTodo } from "../db/owner-todos.ts";
import { getProject } from "../db/projects.ts";
import { getTask, getTaskDetail, updateTask } from "../db/tasks.ts";
import { git } from "../git/exec.ts";

// Действие close_owner_todo (SPR-72): задаче нужен человек в реальном мире (свой аккаунт, оплата, подтверждение).
// Задача закрывается по правилу с отметкой «осталось владельцу» и пунктом в «Делах владельца»: без коммитов —
// merged "-" (без слияния, зависимые не ждут), с коммитами — обычное слияние очереди. Отмена (undoOwnerTodo)
// удаляет пункт и возвращает паузу с тем же вопросом, пока задача не влита.

export interface ActHumanDeps {
  db: DatabaseSync;
  board: Board;
}

type HoldSource = "agent" | "auto" | "owner";

/** Данные отмены: пункт владельца, прежняя пауза и вопрос; no_merge — закрытие было без слияния (merged "-"). */
export interface HumanUndo {
  task_id: string;
  todo_id: number;
  hold_reason: string;
  hold_source: HoldSource;
  question?: { question: string; options: string[]; details: string };
  no_merge: boolean;
}

function holdSource(db: DatabaseSync, pid: number, id: string): HoldSource {
  const ev = (getTaskDetail(db, pid, id)?.events ?? []).findLast((e) => e.kind === "hold" || e.kind === "hold_auto" || e.kind === "hold_owner");
  return ev?.kind === "hold" ? "agent" : ev?.kind === "hold_owner" ? "owner" : "auto";
}

function readQuestion(db: DatabaseSync, pid: number, id: string): { question: string; options: string[]; details: string } | null {
  const row = db.prepare("SELECT question, options, details FROM task_questions WHERE project_id = ? AND task_id = ?").get(pid, id) as
    | { question: string; options: string; details: string }
    | undefined;
  return row ? { question: row.question, options: JSON.parse(row.options) as string[], details: row.details } : null;
}

/** Коммиты ветки задачи сверх основной; ветки нет (задачу не брали) или git не ответил — 0. */
async function branchCommits(db: DatabaseSync, pid: number, taskId: string): Promise<number> {
  const project = getProject(db, pid);
  if (!project) throw new BoardError("not_found", `Проект ${pid} не найден`);
  const res = await git(project.path, ["rev-list", "--count", `${project.main_branch}..task/${taskId}`]);
  if (res.code !== 0) return 0;
  const n = Number(res.stdout.trim());
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Исполнить решение close_owner_todo; отказ — BoardError, задача при отказе не меняется. */
export async function actOwnerTodo(deps: ActHumanDeps, d: AutopilotDecision): Promise<{ text: string; undo: HumanUndo }> {
  const { db, board } = deps;
  const pid = d.project_id;
  if (!d.task_id) throw new BoardError("bad_request", "в решении нет task_id");
  const task = getTask(db, pid, d.task_id);
  if (!task) throw new BoardError("not_found", `${d.task_id} не найдена`);
  if (task.status !== "hold") throw new BoardError("conflict", `${task.id} уже не на паузе — закрывать нечего`);
  const q = readQuestion(db, pid, task.id);
  const reason = (q?.question ?? "").trim() !== "" ? q!.question.trim() : (task.hold_reason ?? "").trim() || d.reason.trim();
  if (reason === "") throw new BoardError("bad_request", `${task.id}: нет причины паузы — нечего оставить владельцу`);
  const holdReason = task.hold_reason ?? "";

  const commits = await branchCommits(db, pid, task.id);
  // владелец мог ответить сам, пока считали коммиты: применяем только к той же паузе
  const fresh = getTask(db, pid, task.id);
  if (!fresh || fresh.status !== "hold" || (fresh.hold_reason ?? "") !== holdReason) {
    throw new BoardError("conflict", `${task.id}: пауза изменилась, пока шёл подсчёт коммитов — решение не применено`);
  }
  const noMerge = commits === 0;
  const undo: HumanUndo = {
    task_id: task.id,
    todo_id: 0,
    hold_reason: holdReason,
    hold_source: holdSource(db, pid, task.id),
    ...(q ? { question: q } : {}),
    no_merge: noMerge,
  };
  const todo = addOwnerTodo(db, { project_id: pid, task_id: task.id, text: `осталось владельцу: ${reason}` });
  undo.todo_id = todo.id;
  try {
    board.closeByRule(pid, task.id, { note: `осталось владельцу: ${reason}`, ...(noMerge ? { merged: "-" as const } : {}) });
  } catch (e) {
    removeOwnerTodo(db, todo.id);
    throw e;
  }
  const text = `автопилот: нужен человек в реальном мире — задача закрыта, осталось владельцу: ${reason}${noMerge ? "" : ` (коммитов в ветке: ${commits}, слияние обычное)`}`;
  board.note(pid, task.id, AUTOPILOT_WHO, text);
  return { text, undo };
}

/**
 * Отмена решения: пункт владельца удаляется, задача снова hold с прежней причиной и видом (вопрос — board.ask),
 * пока она не влита. Закрытие без слияния (merged "-") отменяется: слияния не было, отметка снимается.
 */
export function undoOwnerTodo(deps: Pick<ActHumanDeps, "db" | "board">, action: { project_id: number; undo: unknown }): { text: string } {
  const { db, board } = deps;
  const pid = action.project_id;
  const u = action.undo as Partial<HumanUndo> | null;
  if (!u || typeof u !== "object" || typeof u.task_id !== "string" || typeof u.todo_id !== "number" || typeof u.hold_reason !== "string" || typeof u.no_merge !== "boolean") {
    throw new BoardError("bad_request", "нет данных для отмены");
  }
  const task = getTask(db, pid, u.task_id);
  if (!task) throw new BoardError("not_found", `${u.task_id} не найдена`);
  if (task.status !== "done") throw new BoardError("conflict", `${u.task_id} уже в ${task.status} — отменить решение нельзя`);
  if (isMerged(task) && task.merged !== "-") throw new BoardError("conflict", `${u.task_id} уже влита — отменить решение нельзя`);
  removeOwnerTodo(db, u.todo_id);
  if (u.no_merge) updateTask(db, pid, task.id, { merged: "" });
  const text = "автопилот: решение отменено владельцем";
  // заметка до паузы: последним событием остаётся пауза, пункт «Ждёт меня» — прежнего вида
  board.note(pid, task.id, AUTOPILOT_WHO, text);
  if (u.question && typeof u.question.question === "string" && u.question.question.trim() !== "") {
    board.ask(pid, task.id, { question: u.question.question, options: (u.question.options ?? []) as string[], details: u.question.details ?? "" });
  } else {
    board.hold(pid, task.id, u.hold_reason || "решение автопилота отменено", u.hold_source ?? "auto");
  }
  return { text };
}
