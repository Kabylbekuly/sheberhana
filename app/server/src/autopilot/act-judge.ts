import type { DatabaseSync } from "node:sqlite";
import { AUTOPILOT_JUDGE_MIN_CONFIDENCE, AUTOPILOT_WHO } from "@sheberhana/shared";
import type { AutopilotDecision, AutopilotJudge } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { getTask } from "../db/tasks.ts";
import type { EngineAdapter } from "../engines/types.ts";
import type { DecideEngines } from "./decide.ts";
import { forbiddenTopic } from "./judge-rules.ts";
import { runJudge } from "./judge-run.ts";
import type { JudgeRunDeps, JudgeRunInput, JudgeRunResult } from "./judge-run.ts";

// Действие judge_answer (SPR-71): судья отвечает на вопрос исполнителя за владельца. Низкая уверенность,
// запрещённая тема в ответе или сбой хода — вопрос остаётся владельцу (пауза не трогается, запись failed).
// Отмена возвращает паузу с тем же вопросом (undoJudge), пока задача не взята в работу.

export interface ActJudgeDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  engines: DecideEngines;
  plansDir?: string | undefined;
  logsDir?: string | undefined;
  /** Подмена хода судьи (тесты). */
  runJudge?: (deps: JudgeRunDeps, input: JudgeRunInput) => Promise<JudgeRunResult>;
}

/** Данные отмены: вопрос паузы и её причина до ответа судьи. */
export interface JudgeUndo {
  task_id: string;
  question: string;
  options: string[];
  details: string;
  hold_reason: string;
}

interface QuestionRow {
  question: string;
  options: string[];
  details: string;
}

function readQuestion(db: DatabaseSync, pid: number, id: string): QuestionRow | null {
  const row = db.prepare("SELECT question, options, details FROM task_questions WHERE project_id = ? AND task_id = ?").get(pid, id) as
    | { question: string; options: string; details: string }
    | undefined;
  return row ? { question: row.question, options: JSON.parse(row.options) as string[], details: row.details } : null;
}

const sameQuestion = (a: QuestionRow, b: QuestionRow): boolean => JSON.stringify(a) === JSON.stringify(b);

const label = (engine: string, model: string | null): string => `${engine}${model === null ? "" : `/${model}`}`;

/** Исполнить решение judge_answer; отказ — BoardError, пауза и вопрос при отказе не меняются. */
export async function actJudge(deps: ActJudgeDeps, d: AutopilotDecision): Promise<{ text: string; undo: JudgeUndo; judge: AutopilotJudge }> {
  const { db, board } = deps;
  const pid = d.project_id;
  if (!d.task_id) throw new BoardError("bad_request", "в решении нет task_id");
  if (!d.engine) throw new BoardError("bad_request", "в решении нет движка судьи");
  const task = getTask(db, pid, d.task_id);
  if (!task) throw new BoardError("not_found", `${d.task_id} не найдена`);
  if (task.status !== "hold") throw new BoardError("conflict", `${task.id} уже не на паузе — отвечать не на что`);
  const q = readQuestion(db, pid, task.id);
  if (!q || q.question.trim() === "") throw new BoardError("conflict", `у ${task.id} нет вопроса паузы — отвечать не на что`);
  const holdReason = task.hold_reason ?? "";
  const model = d.model ?? null;
  const judgeLabel = label(d.engine, model);

  const run = deps.runJudge ?? runJudge;
  const res = await run(
    {
      db,
      bus: deps.bus,
      // сервис передаёт полные адаптеры (api/autopilot.ts); тип runner'а уже для decide, тесты подменяют runJudge
      engines: deps.engines as Record<string, EngineAdapter>,
      plansDir: deps.plansDir,
      logsDir: deps.logsDir,
    },
    { projectId: pid, taskId: task.id, question: q.question, options: q.options, details: q.details, judge: { engine: d.engine, model } },
  );
  if ("error" in res) throw new BoardError("conflict", `оставлено владельцу: ${res.error}`);
  const v = res.verdict;
  if (v.confidence < AUTOPILOT_JUDGE_MIN_CONFIDENCE) {
    throw new BoardError("conflict", `оставлено владельцу: уверенность судьи ${v.confidence} ниже ${AUTOPILOT_JUDGE_MIN_CONFIDENCE}`);
  }
  const answer = v.option !== undefined ? q.options[v.option - 1]! : v.answer!;
  const topic = forbiddenTopic({ question: answer, options: [], details: "" });
  if (topic !== null) throw new BoardError("conflict", `оставлено владельцу: ${topic}`);

  // владелец мог ответить сам, пока судья думал: применяем только к той же паузе с тем же вопросом
  const fresh = getTask(db, pid, task.id);
  const freshQ = readQuestion(db, pid, task.id);
  if (!fresh || fresh.status !== "hold" || (fresh.hold_reason ?? "") !== holdReason || !freshQ || !sameQuestion(freshQ, q)) {
    throw new BoardError("conflict", `${task.id}: пауза или вопрос изменились, пока судья думал — ответ не применён`);
  }

  board.answerByJudge(pid, task.id, v.option !== undefined ? { option: v.option } : { text: answer }, {
    who: AUTOPILOT_WHO,
    label: judgeLabel,
    reason: v.reason,
  });
  const judge: AutopilotJudge = {
    question: q.question,
    options: q.options,
    answer,
    ...(v.option !== undefined ? { option: v.option } : {}),
    engine: d.engine,
    ...(model !== null ? { model } : {}),
    reason: v.reason,
    confidence: v.confidence,
  };
  const undo: JudgeUndo = { task_id: task.id, question: q.question, options: q.options, details: q.details, hold_reason: holdReason };
  return { text: `автопилот: судья ${judgeLabel} ответил за владельца: ${answer} — ${v.reason}`, undo, judge };
}

/**
 * Отмена решения судьи: только пока задача в new и не взята. Заметка до паузы, затем тот же вопрос
 * с вариантами (пункт question снова в «Ждёт меня»).
 */
export function undoJudge(deps: Pick<ActJudgeDeps, "db" | "board">, action: { project_id: number; undo: unknown }): { text: string } {
  const { db, board } = deps;
  const pid = action.project_id;
  const u = action.undo as Partial<JudgeUndo> | null;
  if (!u || typeof u !== "object" || typeof u.task_id !== "string" || typeof u.question !== "string" || !Array.isArray(u.options)) {
    throw new BoardError("bad_request", "нет данных для отмены");
  }
  const task = getTask(db, pid, u.task_id);
  if (!task) throw new BoardError("not_found", `${u.task_id} не найдена`);
  if (task.status !== "new" || task.owner) {
    throw new BoardError("conflict", `${u.task_id} уже ${task.status === "new" ? `взята ${task.owner}` : `в ${task.status}`} — отменить решение судьи нельзя`);
  }
  const text = "автопилот: решение судьи отменено владельцем";
  // заметка до паузы: последним событием остаётся пауза, и пункт «Ждёт меня» — вопрос прежнего вида
  board.note(pid, task.id, AUTOPILOT_WHO, text);
  board.ask(pid, task.id, { question: u.question, options: u.options as string[] });
  return { text };
}
