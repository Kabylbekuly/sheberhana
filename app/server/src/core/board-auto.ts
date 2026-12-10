import type { Task } from "@sheberhana/shared";
import type { TaskPatch } from "../db/tasks.ts";
import { BoardError } from "./errors.ts";
import { applyPermissionAnswer, parsePermissionDetails } from "./permission-request.ts";
import type { BoardCore } from "./board-core.ts";

// Выходы автопилота (SPR-72): судья отвечает на вопрос о разрешении команды, правило закрывает задачу с паузы.
// Каждая операция — одна транзакция (core.op); события судьи не считаются ответами владельца (ownerAnswers).

/** Ответ судьи на вопрос о разрешении команды: allow — команду в проект, deny — подсказка, как обойтись без неё. */
export interface PermissionJudgeAnswer {
  allow: boolean;
  hint: string;
}

/** Подпись судьи: who — автор события, label — движок/модель, reason — причина решения. */
export interface JudgeBy {
  who: string;
  label: string;
  reason: string;
}

/**
 * Ответ судьи на вопрос о разрешении команды (не общий вопрос паузы — conflict). Allow — команда в
 * `project.commands` без дублей и заметка «разрешил <label> за владельца: `cmd` — <причина>»; deny — команды
 * не меняются, заметка с подсказкой. Затем снятие с паузы (resumeIn).
 */
export function answerPermissionByJudgeOp(
  core: BoardCore,
  projectId: number,
  id: string,
  input: PermissionJudgeAnswer,
  by: JudgeBy,
): Task {
  const { db, op, needTask, getQuestionDetails, resumeIn } = core;
  return op((log) => {
    const task = needTask(projectId, id);
    if (task.status !== "hold") throw new BoardError("conflict", `${id} нет в hold/ — отвечать не на что`);
    const permission = parsePermissionDetails(getQuestionDetails(projectId, id));
    if (!permission) throw new BoardError("conflict", `${id}: вопрос не о разрешении команды — решает владелец или answerByJudge`);
    const cmd = permission.command;
    if (input.allow) {
      applyPermissionAnswer(db, projectId, permission, permission.allow);
      log.event(projectId, id, by.who, `разрешил ${by.label} за владельца: \`${cmd}\` — ${by.reason}`, "note");
    } else {
      const hint = input.hint.trim();
      if (hint === "") throw new BoardError("bad_request", "при отказе нужна подсказка (hint): как обойтись без команды");
      log.event(projectId, id, by.who, `${by.label} не разрешил \`${cmd}\`: обойдись без неё — ${hint}`, "note");
    }
    return resumeIn(projectId, id, log);
  });
}

/** Данные закрытия по правилу: note — текст правила/решения; merged "-" — закрыть без слияния (как doneHumanOp). */
export interface CloseByRule {
  note: string;
  merged?: "-" | undefined;
}

/**
 * Закрытие задачи с паузы по правилу: hold → done одной транзакцией, событие done «закрыто по правилу: …»,
 * вопрос паузы снимается. С merged = "-" слияния нет — зависимые задачи её не ждут.
 */
export function closeByRuleOp(core: BoardCore, projectId: number, id: string, input: CloseByRule): Task {
  const { op, needText, needTask, openChildrenError, move, dropQuestion } = core;
  return op((log) => {
    needText(input.note, "нужен текст правила (note): почему задача закрывается");
    const task = needTask(projectId, id);
    if (task.status !== "hold") throw new BoardError("conflict", `${id} не в hold/ — закрыть по правилу можно только задачу на паузе`);
    const open = openChildrenError(projectId, id);
    if (open) throw open;
    const patch: TaskPatch = { status: "done", owner: "", hold_reason: "", lenses_pending: false };
    if (input.merged !== undefined) patch.merged = input.merged;
    const t = move(projectId, id, ["hold"], patch, `${id} не в hold/`);
    dropQuestion(projectId, id);
    log.event(projectId, id, "sheber", `закрыто по правилу: ${input.note.trim()}`, "done");
    log.changed(t);
    return t;
  });
}
