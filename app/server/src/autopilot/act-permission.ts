import type { DatabaseSync } from "node:sqlite";
import { AUTOPILOT_JUDGE_MIN_CONFIDENCE, AUTOPILOT_WHO } from "@sheberhana/shared";
import type { AutopilotDecision } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { parsePermissionDetails } from "../core/permission-request.ts";
import { getProject, updateProject } from "../db/projects.ts";
import { getTask } from "../db/tasks.ts";
import type { EngineAdapter } from "../engines/types.ts";
import type { DecideEngines } from "./decide.ts";
import { askerOf, pickJudge } from "./judge-rules.ts";
import type { JudgeRunDeps } from "./judge-run.ts";
import { commandDanger, runPermissionJudge } from "./permission-judge.ts";
import type { PermissionJudgeInput, PermissionJudgeResult } from "./permission-judge.ts";

// Действие judge_permission (SPR-72): пауза «разрешить команду». Опасную команду запрещает жёсткое правило
// без модели; безопасную решает судья другого движка/модели. Ошибка или низкая уверенность — deny с подсказкой
// «команда не проверена — обойдись без неё». Отмена (undoPermission) убирает добавленную команду и возвращает
// паузу с тем же вопросом и details, пока задача не взята в работу.

export interface ActPermissionDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  engines: DecideEngines;
  plansDir?: string | undefined;
  logsDir?: string | undefined;
  /** Подмена хода судьи (тесты). */
  runPermissionJudge?: (deps: JudgeRunDeps, input: PermissionJudgeInput) => Promise<PermissionJudgeResult>;
}

/** Данные отмены: вопрос паузы до решения и добавило ли это действие команду в commands проекта. */
export interface PermissionUndo {
  task_id: string;
  command: string;
  added: boolean;
  question: string;
  options: string[];
  details: string;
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

/** Подсказка, когда команду не удалось проверить: судьи нет, сбой хода или низкая уверенность. */
export const UNVERIFIED_HINT = "команда не проверена — обойдись без неё";

/** Исполнить решение judge_permission; отказ — BoardError, пауза и вопрос при отказе не меняются. */
export async function actPermission(deps: ActPermissionDeps, d: AutopilotDecision): Promise<{ text: string; undo: PermissionUndo }> {
  const { db, board } = deps;
  const pid = d.project_id;
  if (!d.task_id) throw new BoardError("bad_request", "в решении нет task_id");
  const task = getTask(db, pid, d.task_id);
  if (!task) throw new BoardError("not_found", `${d.task_id} не найдена`);
  if (task.status !== "hold") throw new BoardError("conflict", `${task.id} уже не на паузе — отвечать не на что`);
  const q = readQuestion(db, pid, task.id);
  if (!q) throw new BoardError("conflict", `у ${task.id} нет вопроса паузы — отвечать не на что`);
  const permission = parsePermissionDetails(q.details);
  if (!permission) throw new BoardError("conflict", `${task.id}: вопрос не о разрешении команды — решает владелец или judge_answer`);
  const cmd = permission.command;
  const holdReason = task.hold_reason ?? "";
  const undoBase = { task_id: task.id, command: cmd, question: q.question, options: q.options, details: q.details };

  const deny = (hint: string, byLabel: string, reason: string): { text: string; undo: PermissionUndo } => {
    board.answerPermissionByJudge(pid, task.id, { allow: false, hint }, { who: AUTOPILOT_WHO, label: byLabel, reason });
    return { text: `автопилот: ${byLabel} не разрешил \`${cmd}\` — ${reason}`, undo: { ...undoBase, added: false } };
  };

  const danger = commandDanger(cmd);
  if (danger !== null) {
    return deny(`команда опасна (${danger}) — используй разрешённые команды сборки, тестов и чтения или sheber hold`, "правило безопасности", danger);
  }

  const asker = askerOf(db, pid, task.id);
  const pick = pickJudge(db, pid, deps.engines, asker);
  if (pick.judge === null) return deny(UNVERIFIED_HINT, "автопилот", pick.reason);
  const judgeLabel = label(pick.judge.engine, pick.judge.model);

  const run = deps.runPermissionJudge ?? runPermissionJudge;
  const res = await run(
    {
      db,
      bus: deps.bus,
      // сервис передаёт полные адаптеры; тип runner'а уже для decide, тесты подменяют runPermissionJudge
      engines: deps.engines as Record<string, EngineAdapter>,
      plansDir: deps.plansDir,
      logsDir: deps.logsDir,
    },
    { projectId: pid, taskId: task.id, command: cmd, judge: pick.judge },
  );

  // владелец мог ответить сам, пока судья думал: применяем только к той же паузе с тем же вопросом
  const fresh = getTask(db, pid, task.id);
  const freshQ = readQuestion(db, pid, task.id);
  if (!fresh || fresh.status !== "hold" || (fresh.hold_reason ?? "") !== holdReason || !freshQ || !sameQuestion(freshQ, q)) {
    throw new BoardError("conflict", `${task.id}: пауза или вопрос изменились, пока судья думал — решение не применено`);
  }

  if ("error" in res) return deny(UNVERIFIED_HINT, judgeLabel, res.error);
  const v = res.verdict;
  if (v.confidence < AUTOPILOT_JUDGE_MIN_CONFIDENCE) {
    return deny(UNVERIFIED_HINT, judgeLabel, `уверенность судьи ${v.confidence} ниже ${AUTOPILOT_JUDGE_MIN_CONFIDENCE}`);
  }
  if (v.option === 2) {
    return deny(v.hint ?? "используй разрешённые команды проекта или sheber hold", judgeLabel, v.reason);
  }

  const project = getProject(db, pid);
  const added = !(project?.commands ?? []).includes(cmd);
  board.answerPermissionByJudge(pid, task.id, { allow: true, hint: "" }, { who: AUTOPILOT_WHO, label: judgeLabel, reason: v.reason });
  return { text: `автопилот: судья ${judgeLabel} разрешил \`${cmd}\` — ${v.reason}`, undo: { ...undoBase, added } };
}

/**
 * Отмена решения: только пока задача в new и не взята. Команда убирается из commands проекта, только если её
 * добавило это действие; заметка до паузы, затем тот же вопрос с вариантами и details (снова в «Ждёт меня»).
 */
export function undoPermission(deps: Pick<ActPermissionDeps, "db" | "board">, action: { project_id: number; undo: unknown }): { text: string } {
  const { db, board } = deps;
  const pid = action.project_id;
  const u = action.undo as Partial<PermissionUndo> | null;
  if (
    !u || typeof u !== "object" || typeof u.task_id !== "string" || typeof u.command !== "string" ||
    typeof u.added !== "boolean" || typeof u.question !== "string" || !Array.isArray(u.options) || typeof u.details !== "string"
  ) {
    throw new BoardError("bad_request", "нет данных для отмены");
  }
  const task = getTask(db, pid, u.task_id);
  if (!task) throw new BoardError("not_found", `${u.task_id} не найдена`);
  if (task.status !== "new" || task.owner) {
    throw new BoardError("conflict", `${u.task_id} уже ${task.status === "new" ? `взята ${task.owner}` : `в ${task.status}`} — отменить решение нельзя`);
  }
  if (u.added) {
    const project = getProject(db, pid);
    if (project) updateProject(db, pid, { commands: (project.commands ?? []).filter((c) => c !== u.command) });
  }
  const text = "автопилот: решение отменено владельцем";
  // заметка до паузы: последним событием остаётся пауза, и пункт «Ждёт меня» — вопрос прежнего вида
  board.note(pid, task.id, AUTOPILOT_WHO, text);
  board.ask(pid, task.id, { question: u.question, options: u.options as string[], details: u.details });
  return { text };
}
