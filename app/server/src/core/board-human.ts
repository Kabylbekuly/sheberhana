import type { Task, TaskStatus } from "@sheberhana/shared";
import { listTasks } from "../db/tasks.ts";
import type { TaskPatch } from "../db/tasks.ts";
import { BoardError } from "./errors.ts";
import { depsMessage, depsState, isHumanTask } from "./rules.ts";
import type { BoardCore } from "./board-core.ts";

// Задачи для человека (SPR-46): без ветки, проверки, линз и слияния; who — подпись `user:<id>`.
// Каждая операция — одна транзакция (core.op).

/** «Взять»: new → work, владелец задачи — человек; назначение переходит на него. */
export function takeHumanOp(core: BoardCore, projectId: number, id: string, userId: number): Task {
  const { db, op, needHuman, move } = core;
  return op((log) => {
    const task = needHuman(projectId, id);
    if (task.status !== "new") throw new BoardError("conflict", `${id} нет в new — взять можно только новую задачу`);
    const deps = depsMessage(task, depsState(task, listTasks(db, projectId)));
    if (deps) throw new BoardError("conflict", deps);
    const who = `user:${userId}`;
    const t = move(projectId, id, ["new"], { status: "work", owner: who, assignee_user_id: userId }, `${id} уже забрали`);
    log.event(projectId, id, who, "взял в работу", "take");
    log.changed(t);
    return t;
  });
}

/**
 * «Готово» с комментарием: work → done и сразу считается завершённой — слияния нет, merged = «-» (как у звена,
 * влитого вместе с вершиной цепочки), чтобы очередь слияния, зависимости и перезапуск её не ждали.
 */
export function doneHumanOp(core: BoardCore, projectId: number, id: string, userId: number, comment: string): Task {
  const { op, needText, needHuman, openChildrenError, move, parentEvent } = core;
  return op((log) => {
    needText(comment, "нужен комментарий: что сделано");
    const task = needHuman(projectId, id);
    if (task.status !== "work") throw new BoardError("conflict", `${id} не в work — закрыть можно только взятую задачу`);
    const early = openChildrenError(projectId, id);
    if (early) throw early;
    const t = move(projectId, id, ["work"], { status: "done", merged: "-", closed_by: userId, hold_reason: "" }, `${id} не в work`);
    log.event(projectId, id, `user:${userId}`, `готово: ${comment.trim()}`, "done");
    log.changed(t);
    if (t.parent_id) parentEvent(projectId, t.parent_id, `подзадача ${id} закрыта человеком`, log);
    return t;
  });
}

/** «Вернуть»: work → new; назначение остаётся. */
export function releaseHumanOp(core: BoardCore, projectId: number, id: string, who: string, reason?: string): Task {
  const { op, needHuman, move } = core;
  return op((log) => {
    const task = needHuman(projectId, id);
    if (task.status !== "work") throw new BoardError("conflict", `${id} не в work`);
    const t = move(projectId, id, ["work"], { status: "new", owner: "" }, `${id} не в work`);
    const why = reason && reason.trim() !== "" ? reason.trim() : "без причины";
    log.event(projectId, id, who, `возвращена в new: ${why}`, "release");
    log.changed(t);
    return t;
  });
}

/**
 * Назначить человеку (userId) или снять назначение (null). Назначение делает задачу задачей для человека; у
 * задачи для агента — только пока её никто не делает (draft, new, hold). Взятая человеком при переназначении
 * другому возвращается в new — новый исполнитель берёт её сам.
 */
export function assignHumanOp(core: BoardCore, projectId: number, id: string, userId: number | null, who: string, name?: string): Task {
  const { op, needTask, move } = core;
  return op((log) => {
    const task = needTask(projectId, id);
    const free: TaskStatus[] = isHumanTask(task) ? ["draft", "new", "hold", "work"] : ["draft", "new", "hold"];
    if (!free.includes(task.status)) {
      throw new BoardError("conflict", `${id} в ${task.status}: назначить человеку можно задачу, которую никто не делает (draft, new, hold)`);
    }
    if (userId !== null && task.assignee_user_id === userId && isHumanTask(task)) return task;
    const patch: TaskPatch = { kind: "human", assignee_user_id: userId };
    const back = task.status === "work" && task.owner !== `user:${userId}`;
    if (back) Object.assign(patch, { status: "new", owner: "" });
    const t = move(projectId, id, [task.status], patch, `${id} успели передвинуть`);
    const text = userId === null ? "назначение снято" : `назначена ${name ?? `user:${userId}`}`;
    log.event(projectId, id, who, `${isHumanTask(task) ? "" : "задача для человека; "}${text}${back ? "; возвращена в new" : ""}`, back ? "release" : "note");
    log.changed(t);
    return t;
  });
}
