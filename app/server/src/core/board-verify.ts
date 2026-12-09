import type { Task } from "@sheberhana/shared";
import { BoardError } from "./errors.ts";
import type { BoardCore } from "./board-core.ts";
import { LENSES_PENDING } from "./review.ts";
import { VERIFY_TAKE, needsVerifier } from "./verify-agent.ts";

// Операции доски для галочки «Проверка другим агентом» (core/verify-agent.ts). Каждая — одна транзакция.

/**
 * Проверяющий-другой-агент берёт закрытую задачу: done (или review без проверяющего) → review с проверяющим,
 * в одной транзакции — обычный проверяющий не перехватит её между переходами.
 */
export function verifyTakeOp(core: BoardCore, projectId: number, id: string, reviewer: string, label: string): Task {
  const { op, needText, needTask, move } = core;
  return op((log) => {
    needText(reviewer, "verifyTake: нужно имя проверяющего");
    const task = needTask(projectId, id);
    if (!needsVerifier(task)) throw new BoardError("conflict", `${id}: проверка другим агентом у задачи не включена`);
    if (task.lenses_pending) throw new BoardError("conflict", LENSES_PENDING(id));
    if ((task.status !== "done" && task.status !== "review") || task.reviewer) {
      throw new BoardError("conflict", `${id}: проверить другим агентом можно только закрытую задачу без проверяющего`);
    }
    const t = move(projectId, id, [task.status], { status: "review", reviewer }, `${id}: задачу успели передвинуть`);
    log.event(projectId, id, "sheber", `${VERIFY_TAKE}: ${label}`, "to_review");
    log.changed(t);
    return t;
  });
}

/**
 * Задача идёт к слиянию без (повторной) проверки: review/done → done, проверяющий снят. why — заметка в журнал;
 * «не проверена» начинается с UNVERIFIED.
 */
export function verifySkipOp(core: BoardCore, projectId: number, id: string, why: string): Task {
  const { op, needTask, move } = core;
  return op((log) => {
    const task = needTask(projectId, id);
    if (task.status !== "review" && task.status !== "done") {
      throw new BoardError("conflict", `${id}: задача уже ${task.status}, к слиянию её не отправить`);
    }
    const t = move(projectId, id, [task.status], { status: "done", reviewer: "" }, `${id}: задачу успели передвинуть`);
    log.event(projectId, id, "sheber", why, "note");
    log.changed(t);
    return t;
  });
}
