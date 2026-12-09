import fs from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { AUTOPILOT_WHO } from "@sheberhana/shared";
import type { AutopilotActionKind, AutopilotDecision, Task, TaskStatus } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import { BoardError } from "../core/errors.ts";
import { isMerged } from "../core/rules.ts";
import { nowMinute } from "../core/time.ts";
import { engineFaulty, markEngineFault } from "../db/engine-faults.ts";
import { activeLimitHits } from "../db/quota.ts";
import { lastWorkerRun } from "../db/runs.ts";
import { getTask, getTaskDetail, listTasks, updateTask } from "../db/tasks.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { fallbackLinks } from "../runner/fallback.ts";
import { stillWorking } from "../runner/task-abort.ts";
import { runLogPath } from "../runner/worker-execute.ts";
import { quoteUntrusted, undoRetry } from "./act-retry.ts";
import type { RetryUndo } from "./act-retry.ts";

// Автопилот разбирает паузу «сбой окружения/движка»: повтор на другом движке/модели (сбойный на время
// не берётся) или задача-починка окружения, которую исходная ждёт зависимостью. Отмена — undoEnv.

export const ENV_ACTIONS = ["retry_env", "repair_env"] as const satisfies readonly AutopilotActionKind[];
export type EnvAction = (typeof ENV_ACTIONS)[number];

/** Сколько retry_env по одной задаче до задачи-починки — порог для HOLD_ROUTER. */
export const ENV_RETRY_MAX = 3;

/** Строк хвоста лога запуска в теле задачи-починки. */
const LOG_TAIL_LINES = 40;

export interface ActEnvDeps {
  db: DatabaseSync;
  board: Board;
  /** Движки сервиса — запасная цепочка пропускает платные в цепочке по умолчанию. */
  engines: Record<string, Pick<EngineAdapter, "paid">>;
  /** Имя живого исполнителя на задаче (ждёт его ухода), null — свободна. Без пула — не проверяется. */
  waitTaskFree?: (projectId: number, taskId: string) => Promise<string | null>;
  /** Папка логов запусков (`run-<id>.log`) — хвост лога в тело починки. Нет — без лога. */
  logsDir?: string;
  /** Подмена времени (тесты). */
  now?: () => Date;
}

/** Данные отмены: прежние поля задачи и починка, если действие её создало. */
export interface EnvUndo extends RetryUndo {
  repair_task_id?: string;
  /** false — починка уже была открыта, отмена её не трогает. */
  repair_created?: boolean;
}

type HoldSource = "agent" | "auto" | "owner";

function needIdle(db: DatabaseSync, pid: number, id: string | undefined): Task {
  if (!id) throw new BoardError("bad_request", "в решении нет task_id");
  const task = getTask(db, pid, id);
  if (!task) throw new BoardError("not_found", `${id} не найдена`);
  if (task.status !== "hold" && task.status !== "new") {
    throw new BoardError("conflict", `${id} в ${task.status} — автопилот повторяет только задачи на паузе или в new`);
  }
  if (task.status === "new" && task.owner) throw new BoardError("conflict", `${id} уже взята ${task.owner}`);
  return task;
}

async function freeTask(deps: ActEnvDeps, pid: number, id: string | undefined): Promise<Task> {
  needIdle(deps.db, pid, id);
  if (deps.waitTaskFree) {
    const who = await deps.waitTaskFree(pid, id!);
    if (who) throw new BoardError("conflict", stillWorking(who));
  }
  return needIdle(deps.db, pid, id);
}

function holdSource(db: DatabaseSync, pid: number, id: string): HoldSource {
  const ev = (getTaskDetail(db, pid, id)?.events ?? []).findLast((e) => e.kind === "hold" || e.kind === "hold_auto" || e.kind === "hold_owner");
  return ev?.kind === "hold" ? "agent" : ev?.kind === "hold_owner" ? "owner" : "auto";
}

function baseUndo(db: DatabaseSync, pid: number, task: Task): RetryUndo {
  if (task.status !== "hold") return { task_id: task.id, status: task.status, hold_reason: task.hold_reason ?? "" };
  const row = db.prepare("SELECT question, options FROM task_questions WHERE project_id = ? AND task_id = ?").get(pid, task.id) as
    | { question: string; options: string }
    | undefined;
  return {
    task_id: task.id,
    status: task.status,
    hold_reason: task.hold_reason ?? "",
    hold_source: holdSource(db, pid, task.id),
    ...(row ? { question: { question: row.question, options: JSON.parse(row.options) as string[] } } : {}),
  };
}

function setEngineModel(db: DatabaseSync, pid: number, id: string, engine: string, model: string | null): void {
  // null пишется в колонку как NULL (как сброс модели в runner/fallback.ts)
  updateTask(db, pid, id, { engine, model: model as string });
}

function resumeIfHold(board: Board, pid: number, task: Task): void {
  if (task.status === "hold") board.resume(pid, task.id);
}

/** Движок/модель последнего запуска задачи; запуска нет — поля задачи. */
function lastPair(db: DatabaseSync, pid: number, task: Task): { engine: string | null; model: string | null } {
  const run = lastWorkerRun(db, pid, task.id);
  return { engine: run?.engine ?? task.engine ?? null, model: run?.model ?? task.model ?? null };
}

const label = (p: { engine: string | null; model: string | null }): string =>
  p.engine ? `${p.engine}${p.model ? ` ${p.model}` : ""}` : "движок неизвестен";

/**
 * Повтор после сбоя окружения: движок/модель последнего запуска помечается сбойным на ENGINE_FAULT_MS,
 * задача уходит на первое годное звено запасной цепочки (не сбойное, без лимита, не прежняя пара) и снимается
 * с паузы. Годного звена нет — BoardError, задача не тронута.
 */
export async function actRetryEnv(deps: ActEnvDeps, d: AutopilotDecision): Promise<{ text: string; undo: EnvUndo }> {
  const { db, board } = deps;
  const now = deps.now?.() ?? new Date();
  const pid = d.project_id;
  const task = await freeTask(deps, pid, d.task_id);
  const prev = lastPair(db, pid, task);
  if (!prev.engine) throw new BoardError("bad_request", `${task.id}: нет движка последнего запуска — нечего помечать сбойным`);
  const { links } = fallbackLinks(db, pid, deps.engines, prev.engine);
  const limited = new Set(activeLimitHits(db, now).map((h) => h.engine));
  const next = links.find((l) => {
    // звено без модели на том же движке оставило бы прежнюю модель — это та же пара
    const model = l.model ?? (l.engine === prev.engine ? prev.model : null);
    if (l.engine === prev.engine && model === prev.model) return false;
    return !limited.has(l.engine) && !engineFaulty(db, l.engine, model, now);
  });
  if (!next) {
    throw new BoardError("conflict", `повтор невозможен: нет годного звена запасной цепочки (сбойные, на лимите или прежняя пара ${label(prev)})`);
  }
  const undo: EnvUndo = { ...baseUndo(db, pid, task), engine: task.engine ?? null, model: task.model ?? null };
  markEngineFault(db, { engine: prev.engine, model: prev.model, reason: d.reason }, now);
  setEngineModel(db, pid, task.id, next.engine, next.model ?? null);
  resumeIfHold(board, pid, task);
  const text = `автопилот: сбой окружения на ${label(prev)} — повтор на ${label({ engine: next.engine, model: next.model ?? null })} — ${d.reason}`;
  board.note(pid, task.id, AUTOPILOT_WHO, text);
  return { text, undo };
}

/** Хвост лога последнего запуска задачи; нет папки логов, запуска или файла — пусто. */
async function logTail(deps: ActEnvDeps, pid: number, taskId: string): Promise<string[]> {
  if (!deps.logsDir) return [];
  const run = lastWorkerRun(deps.db, pid, taskId);
  if (!run) return [];
  try {
    const text = await fs.readFile(runLogPath(deps.logsDir, run.id), "utf8");
    return text.replace(/\r\n?/g, "\n").split("\n").slice(-LOG_TAIL_LINES);
  } catch {
    return [];
  }
}

/** Открытая починка окружения проекта с той же причиной (цитата причины в теле); нет — null. */
function openRepair(db: DatabaseSync, pid: number, quotedReasons: string[]): Task | null {
  const open = listTasks(db, pid).filter((t) => t.id.includes("-SERVER-ENV_FIX_") && t.status !== "old" && !isMerged(t));
  return (
    open.find((t) => {
      const body = getTaskDetail(db, pid, t.id)?.body ?? "";
      return quotedReasons.some((q) => body.includes(q));
    }) ?? null
  );
}

/**
 * Задача-починка окружения: P1, сразу в очереди (без вопроса владельцу), тело — причина паузы, движок/модель,
 * хвост лога запуска и задача-источник. Исходная снимается с паузы и ждёт починку зависимостью.
 * Повтор по той же причине — заметка в открытую починку, а не новая задача.
 */
export async function actRepairEnv(deps: ActEnvDeps, d: AutopilotDecision): Promise<{ text: string; undo: EnvUndo }> {
  const { db, board } = deps;
  const now = deps.now?.() ?? new Date();
  const pid = d.project_id;
  const task = await freeTask(deps, pid, d.task_id);
  const prev = lastPair(db, pid, task);
  const pauseReason = task.hold_reason?.trim() || d.reason;
  const quotedPause = quoteUntrusted([pauseReason]).join("\n");
  const quotedDecision = quoteUntrusted([d.reason]).join("\n");
  // повтор находим и по причине паузы, и по причине решения: после снятия паузы hold_reason уже пуст
  const quotedReasons = quotedPause === quotedDecision ? [quotedPause] : [quotedPause, quotedDecision];
  const existing = openRepair(db, pid, quotedReasons);
  const undo: EnvUndo = { ...baseUndo(db, pid, task), depends_on: [...task.depends_on] };
  if (existing) {
    undo.repair_task_id = existing.id;
    undo.repair_created = false;
    if (!task.depends_on.includes(existing.id)) board.update(pid, task.id, { depends_on: [...task.depends_on, existing.id] });
    resumeIfHold(board, pid, task);
    board.note(pid, existing.id, AUTOPILOT_WHO, `автопилот: ${task.id} снова упёрлась в тот же сбой окружения — ${d.reason}`);
    const text = `автопилот: починка ${existing.id} уже открыта — заметка добавлена, ${task.id} ждёт её — ${d.reason}`;
    board.note(pid, task.id, AUTOPILOT_WHO, text);
    return { text, undo };
  }
  const tail = await logTail(deps, pid, task.id);
  const base = `SPR-${task.sprint}-SERVER-ENV_FIX_${nowMinute(now).replace(/[-: ]/g, "")}`;
  let id = base;
  for (let n = 2; getTask(db, pid, id); n++) id = `${base}_${n}`;
  const body = [
    "## Цель",
    `Починить окружение, чтобы задача ${task.id} снова могла выполняться.`,
    "",
    "## Сбой (автопилот)",
    `- задача-источник: ${task.id}`,
    `- движок/модель: ${label(prev)}`,
    "",
    quotedPause,
    ...(quotedDecision !== quotedPause ? ["", quotedDecision] : []),
    "",
    "## Хвост лога запуска",
    tail.length > 0 ? quoteUntrusted(tail).join("\n") : "лога запуска нет",
    "",
  ].join("\n");
  board.create(pid, { id, title: `Починить окружение: ${label(prev)}`, priority: "P1", body });
  undo.repair_task_id = id;
  undo.repair_created = true;
  board.update(pid, task.id, { depends_on: [...task.depends_on, id] });
  resumeIfHold(board, pid, task);
  const text = `автопилот: починка окружения — задача ${id}, ${task.id} ждёт её — ${d.reason}`;
  board.note(pid, task.id, AUTOPILOT_WHO, text);
  return { text, undo };
}

/** Исполнить решение по сбою окружения; ошибка — BoardError, задача при отказе не меняется. */
export async function actEnv(deps: ActEnvDeps, decision: AutopilotDecision): Promise<{ text: string; undo: unknown | null }> {
  switch (decision.action) {
    case "retry_env":
      return actRetryEnv(deps, decision);
    case "repair_env":
      return actRepairEnv(deps, decision);
    default:
      throw new BoardError("bad_request", `${decision.action} — не действие сбоя окружения`);
  }
}

/**
 * Отмена: исходная задача снова на паузе с прежней причиной и видом (undoRetry). Созданная починка уходит
 * в архив (old), если её ещё не взяли; взяли — conflict без изменений. Уже открытую починку отмена не трогает.
 */
export function undoEnv(
  deps: Pick<ActEnvDeps, "db" | "board">,
  action: { project_id: number; action: AutopilotActionKind; undo: unknown },
): { text: string } {
  if (action.action !== "retry_env" && action.action !== "repair_env") {
    throw new BoardError("bad_request", `${action.action} — не действие сбоя окружения`);
  }
  const u = action.undo as Partial<EnvUndo> | null;
  if (!u || typeof u !== "object" || typeof u.task_id !== "string" || typeof u.status !== "string") {
    throw new BoardError("bad_request", "нет данных для отмены");
  }
  const { db, board } = deps;
  const pid = action.project_id;
  if (action.action === "repair_env" && u.repair_created && u.repair_task_id) {
    const repair = getTask(db, pid, u.repair_task_id);
    if (!repair) throw new BoardError("not_found", `${u.repair_task_id} не найдена`);
    const idle: TaskStatus[] = ["draft", "new", "hold"];
    if (!idle.includes(repair.status) || repair.owner) {
      throw new BoardError("conflict", `починка ${repair.id} уже ${repair.owner ? `взята ${repair.owner}` : `в ${repair.status}`} — отменить решение нельзя`);
    }
    const src = getTask(db, pid, u.task_id);
    if (!src) throw new BoardError("not_found", `${u.task_id} не найдена`);
    if (src.status !== "new" || src.owner) {
      throw new BoardError("conflict", `${u.task_id} уже ${src.status === "new" ? `взята ${src.owner}` : `в ${src.status}`} — отменить решение нельзя`);
    }
    board.note(pid, repair.id, AUTOPILOT_WHO, "автопилот: решение отменено владельцем — починка закрыта без выполнения");
    board.archive(pid, repair.id, "решение автопилота отменено владельцем", AUTOPILOT_WHO);
  }
  return undoRetry(deps, { project_id: pid, action: action.action, undo: u });
}
