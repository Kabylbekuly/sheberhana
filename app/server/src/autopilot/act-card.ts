import type { DatabaseSync } from "node:sqlite";
import { AUTOPILOT_JUDGE_MIN_CONFIDENCE, AUTOPILOT_WHO, CARD_INCOMPLETE_PREFIX, isFreeScope } from "@sheberhana/shared";
import type { AutopilotDecision, Task } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import { getTask, getTaskDetail } from "../db/tasks.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { git } from "../git/exec.ts";
import type { DecideEngines } from "./decide.ts";
import { runCardLead, validateCard } from "./card-run.ts";
import type { CardRunDeps, CardRunInput, CardRunResult } from "./card-run.ts";

// Действие rewrite_card (SPR-72): техлид сам переписывает неясную карточку и заполняет scope по коду main,
// задача возвращается в очередь без владельца. Низкая уверенность, битый ответ или путь вне репозитория —
// карточка не меняется (BoardError «оставлено владельцу: …»). Отмена возвращает прежние тело, scope и паузу.

export interface ActCardDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  engines: DecideEngines;
  plansDir?: string | undefined;
  logsDir?: string | undefined;
  /** Подмена хода техлида (тесты). */
  runCardLead?: (deps: CardRunDeps, input: CardRunInput) => Promise<CardRunResult>;
}

/** Данные отмены: прежние тело, scope, статус и причина паузы (с вопросом, если он был). */
export interface CardUndo {
  task_id: string;
  body: string;
  scope: string[];
  status: "hold" | "new";
  hold_reason: string;
  question?: string;
  options?: string[];
}

interface QuestionRow {
  question: string;
  options: string[];
}

function readQuestion(db: DatabaseSync, pid: number, id: string): QuestionRow | null {
  const row = db.prepare("SELECT question, options FROM task_questions WHERE project_id = ? AND task_id = ?").get(pid, id) as
    | { question: string; options: string }
    | undefined;
  return row ? { question: row.question, options: JSON.parse(row.options) as string[] } : null;
}

const label = (engine: string, model: string | null): string => `${engine}${model === null ? "" : `/${model}`}`;

/** Карточку можно переписать: задача на паузе или ещё в new с пустым scope и не взята. */
function eligible(task: Task): boolean {
  if (task.status === "hold") return true;
  return task.status === "new" && !task.owner && isFreeScope(task.scope);
}

/** Исполнить решение rewrite_card; отказ — BoardError, карточка при отказе не меняется. */
export async function actRewriteCard(deps: ActCardDeps, d: AutopilotDecision): Promise<{ text: string; undo: CardUndo }> {
  const { db, board } = deps;
  const pid = d.project_id;
  if (!d.task_id) throw new BoardError("bad_request", "в решении нет task_id");
  if (!d.engine) throw new BoardError("bad_request", "в решении нет движка техлида");
  const task = getTask(db, pid, d.task_id);
  if (!task) throw new BoardError("not_found", `${d.task_id} не найдена`);
  if (!eligible(task)) {
    throw new BoardError("conflict", `${task.id} не на паузе и не в new с пустым scope — карточку переписывать не нужно`);
  }
  const detail = getTaskDetail(db, pid, task.id)!;
  const wasHold = task.status === "hold";
  const holdReason = task.hold_reason ?? "";
  const reason = wasHold ? holdReason : `${CARD_INCOMPLETE_PREFIX}: ${task.incomplete ?? "пустой scope"}`;
  const q = readQuestion(db, pid, task.id);
  const project = getProject(db, pid);
  if (!project) throw new BoardError("not_found", `Проект ${pid} не найден`);
  const ls = await git(project.path, ["ls-tree", "-r", "--name-only", project.main_branch]);
  if (ls.code !== 0) {
    throw new BoardError("conflict", `оставлено владельцу: git ls-tree ${project.main_branch}: ${ls.stderr.trim()}`);
  }
  const repoFiles = ls.stdout.split("\n").filter((l) => l !== "");
  const model = d.model ?? null;
  const leadLabel = label(d.engine, model);

  const run = deps.runCardLead ?? runCardLead;
  const res = await run(
    {
      db,
      bus: deps.bus,
      // сервис передаёт полные адаптеры; тип runner'а уже для decide, тесты подменяют runCardLead
      engines: deps.engines as Record<string, EngineAdapter>,
      plansDir: deps.plansDir,
      logsDir: deps.logsDir,
    },
    {
      projectId: pid,
      taskId: task.id,
      reason,
      ...(q ? { question: q.question, options: q.options } : {}),
      repoFiles,
      lead: { engine: d.engine, model },
    },
  );
  if ("error" in res) throw new BoardError("conflict", `оставлено владельцу: ${res.error}`);
  if (res.confidence < AUTOPILOT_JUDGE_MIN_CONFIDENCE) {
    throw new BoardError("conflict", `оставлено владельцу: уверенность техлида ${res.confidence} ниже ${AUTOPILOT_JUDGE_MIN_CONFIDENCE}`);
  }
  const bad = validateCard(repoFiles, res);
  if (bad !== null) throw new BoardError("conflict", `оставлено владельцу: ${bad}`);

  // владелец мог поправить карточку или взять задачу, пока техлид думал: применяем только к прежней карточке
  const fresh = getTaskDetail(db, pid, task.id);
  if (
    !fresh ||
    fresh.status !== task.status ||
    (fresh.hold_reason ?? "") !== holdReason ||
    fresh.body !== detail.body ||
    JSON.stringify(fresh.scope) !== JSON.stringify(detail.scope) ||
    (!wasHold && fresh.owner)
  ) {
    throw new BoardError("conflict", `${task.id}: карточка изменилась, пока техлид думал — правка не применена`);
  }

  board.update(pid, task.id, { body: res.body, scope: res.scope });
  board.note(pid, task.id, AUTOPILOT_WHO, `техлид переписал карточку: ${res.reason}`);
  if (wasHold) board.resume(pid, task.id);
  const undo: CardUndo = {
    task_id: task.id,
    body: detail.body,
    scope: detail.scope,
    status: wasHold ? "hold" : "new",
    hold_reason: holdReason,
    ...(q ? { question: q.question, options: q.options } : {}),
  };
  return { text: `автопилот: техлид ${leadLabel} переписал карточку: ${res.reason}`, undo };
}

/**
 * Отмена правки карточки: только пока задача в new и не взята. Прежние тело и scope, заметка, затем прежняя
 * пауза (вопрос — board.ask, обычная причина — board.hold); для new с пустым scope задача остаётся в new.
 */
export function undoRewriteCard(deps: Pick<ActCardDeps, "db" | "board">, action: { project_id: number; undo: unknown }): { text: string } {
  const { db, board } = deps;
  const pid = action.project_id;
  const u = action.undo as Partial<CardUndo> | null;
  if (
    !u ||
    typeof u !== "object" ||
    typeof u.task_id !== "string" ||
    typeof u.body !== "string" ||
    !Array.isArray(u.scope) ||
    (u.status !== "hold" && u.status !== "new") ||
    typeof u.hold_reason !== "string"
  ) {
    throw new BoardError("bad_request", "нет данных для отмены");
  }
  const task = getTask(db, pid, u.task_id);
  if (!task) throw new BoardError("not_found", `${u.task_id} не найдена`);
  if (task.status !== "new" || task.owner) {
    throw new BoardError(
      "conflict",
      `${u.task_id} уже ${task.status === "new" ? `взята ${task.owner}` : `в ${task.status}`} — отменить правку карточки нельзя`,
    );
  }
  board.update(pid, task.id, { body: u.body, scope: u.scope as string[] });
  const text = "автопилот: правка карточки отменена владельцем";
  // заметка до паузы: последним событием остаётся пауза, пункт «Ждёт меня» — прежнего вида
  board.note(pid, task.id, AUTOPILOT_WHO, text);
  if (u.status === "hold") {
    if (typeof u.question === "string" && u.question.trim() !== "") {
      board.ask(pid, task.id, { question: u.question, options: (u.options ?? []) as string[] });
    } else {
      board.hold(pid, task.id, u.hold_reason);
    }
  }
  return { text };
}