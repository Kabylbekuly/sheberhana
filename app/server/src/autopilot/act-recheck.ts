import type { DatabaseSync } from "node:sqlite";
import { AUTOPILOT_WHO } from "@sheberhana/shared";
import type { AutopilotDecision, Task } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import { failTail } from "../core/board.ts";
import { BoardError } from "../core/errors.ts";
import { isMerged } from "../core/rules.ts";
import { nowMinute } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { getTask, getTaskDetail, listTasks } from "../db/tasks.ts";
import { taskWorktree } from "../git/worktree.ts";
import { nestedSandboxFailures, runCheck } from "../runner/check.ts";
import type { CheckResult, RunCheckOptions } from "../runner/check.ts";
import { doneCheck } from "../runner/session.ts";
import { stillWorking } from "../runner/task-abort.ts";
import { quoteUntrusted } from "./act-retry.ts";

// Действие recheck_sandbox (SPR-72): повтор проверки задачи, застрявшей на падении проверки, — всегда в песочнице
// (решение владельца: без песочницы тесты агента читают секреты). Зелено — закрытие по правилу; красное только из-за
// вложенной песочницы — закрытие по правилу и задача-починка; другие падения — возврат исполнителю без паузы.

export interface ActRecheckDeps {
  db: DatabaseSync;
  board: Board;
  /** Повтор проверки (тесты подменяют); по умолчанию runCheck — он всегда в песочнице. */
  check?: (dir: string, command: string, opts?: RunCheckOptions) => Promise<CheckResult>;
  /** Имя живого исполнителя на задаче, null — свободна. Для задачи в work обязательна: живой исполнитель — отказ. */
  waitTaskFree?: (projectId: number, taskId: string) => Promise<string | null>;
  /** Подмена времени (тесты): время в ID задачи-починки. */
  now?: () => Date;
}

type HoldSource = "agent" | "auto" | "owner";

/** Данные отмены: прежняя пауза и состояние после действия; fix_task_id — только если починка создана этим действием. */
export interface RecheckUndo {
  task_id: string;
  /** Куда действие перевело задачу: done — закрыта по правилу, new — возвращена исполнителю. */
  status: "done" | "new";
  hold_reason: string;
  hold_source: HoldSource;
  question?: { question: string; options: string[] };
  fix_task_id?: string;
}

function needRecheckable(db: DatabaseSync, pid: number, id: string | undefined): Task {
  if (!id) throw new BoardError("bad_request", "в решении нет task_id");
  const task = getTask(db, pid, id);
  if (!task) throw new BoardError("not_found", `${id} не найдена`);
  if (task.status !== "hold" && task.status !== "work") {
    throw new BoardError("conflict", `${id} в ${task.status} — повтор проверки только для задачи на паузе или в work с мёртвым исполнителем`);
  }
  return task;
}

function holdSource(db: DatabaseSync, pid: number, id: string): HoldSource {
  const ev = (getTaskDetail(db, pid, id)?.events ?? []).findLast((e) => e.kind === "hold" || e.kind === "hold_auto" || e.kind === "hold_owner");
  return ev?.kind === "hold" ? "agent" : ev?.kind === "hold_owner" ? "owner" : "auto";
}

function holdQuestion(db: DatabaseSync, pid: number, id: string): { question: string; options: string[] } | null {
  const row = db.prepare("SELECT question, options FROM task_questions WHERE project_id = ? AND task_id = ?").get(pid, id) as
    | { question: string; options: string }
    | undefined;
  return row ? { question: row.question, options: JSON.parse(row.options) as string[] } : null;
}

/** Открытая задача-починка проверки (SANDBOX_FIX или FULL_CHECK_FIX): не в архиве и не влита; последняя по времени создания. */
function openFixTask(db: DatabaseSync, pid: number): Task | undefined {
  return listTasks(db, pid)
    .filter((t) => /-SERVER-(?:SANDBOX|FULL_CHECK)_FIX_/.test(t.id) && t.status !== "old" && !isMerged(t))
    .sort((a, b) => a.created.localeCompare(b.created))
    .at(-1);
}

function fixBody(source: Task, failed: string[], output: string): string {
  return [
    "## Цель",
    `Проверка задачи ${source.id} в песочнице падает только из-за вложенной песочницы (sandbox-exec не применяется — процесс уже в песочнице).`,
    "Починить тесты так, чтобы они проходили в песочнице проверки; исходная задача закрыта по правилу и ждёт этой починки.",
    "",
    "Упавшие тесты:",
    ...failed.map((f) => `- ${f}`),
    "",
    `Исходная задача: ${source.id} — ${source.title}`,
    "",
    "Конец вывода проверки:",
    ...quoteUntrusted([failTail(output)]),
    "",
    "## Критерии готовности",
    "- [ ] Упавшие тесты проходят в песочнице проверки",
    "",
    "## Итог",
    "",
  ].join("\n");
}

/** Задача-починка: открытая уже есть — заметка в неё; иначе новая SPR-<спринт>-SERVER-SANDBOX_FIX_<время>. */
function ensureFixTask(deps: ActRecheckDeps, source: Task, failed: string[], output: string): { id: string; created: boolean } {
  const { db, board } = deps;
  const pid = source.project_id;
  const open = openFixTask(db, pid);
  const text = `проверка ${source.id} падает только из-за вложенной песочницы: ${failed.join("; ")}`;
  if (open) {
    board.note(pid, open.id, AUTOPILOT_WHO, text);
    return { id: open.id, created: false };
  }
  const base = `SPR-${source.sprint}-SERVER-SANDBOX_FIX_${nowMinute(deps.now?.() ?? new Date()).replace(/[-: ]/g, "")}`;
  let id = base;
  for (let n = 2; getTask(db, pid, id); n++) id = `${base}_${n}`;
  board.create(pid, { id, title: "Починить: проверка падает в песочнице (вложенная песочница)", priority: "P1", body: fixBody(source, failed, output) });
  board.note(pid, id, AUTOPILOT_WHO, `обнаружена из ${source.id}: ${text}`);
  return { id, created: true };
}

/** Исполнить решение recheck_sandbox; отказ — BoardError. Проверка всегда в песочнице, без песочницы не запускается. */
export async function actRecheck(deps: ActRecheckDeps, d: AutopilotDecision): Promise<{ text: string; undo: RecheckUndo }> {
  const { db, board } = deps;
  const pid = d.project_id;
  if (d.action !== "recheck_sandbox") throw new BoardError("bad_request", `${d.action} — не повтор проверки`);
  let task = needRecheckable(db, pid, d.task_id);
  if (task.status === "work" && !deps.waitTaskFree) {
    throw new BoardError("conflict", `${task.id} в work — без пула исполнителей нельзя убедиться, что исполнитель мёртв`);
  }
  if (deps.waitTaskFree) {
    const who = await deps.waitTaskFree(pid, task.id);
    if (who) throw new BoardError("conflict", stillWorking(who));
  }
  task = needRecheckable(db, pid, d.task_id);

  let undo: RecheckUndo;
  if (task.status === "hold") {
    const question = holdQuestion(db, pid, task.id);
    undo = {
      task_id: task.id,
      status: "done",
      hold_reason: task.hold_reason ?? "",
      hold_source: holdSource(db, pid, task.id),
      ...(question ? { question } : {}),
    };
  } else {
    // work с мёртвым исполнителем (check_failed): пауза с причиной отклонённого закрытия — с неё работает closeByRule
    const ev = (getTaskDetail(db, pid, task.id)?.events ?? []).findLast((e) => e.kind === "check_failed");
    const reason = ev?.text ?? "проверка при закрытии не прошла";
    board.hold(pid, task.id, reason, "auto");
    undo = { task_id: task.id, status: "done", hold_reason: reason, hold_source: "auto" };
  }

  const project = getProject(db, pid);
  if (!project) throw new BoardError("not_found", `Проект ${pid} не найден`);
  const { kind, command } = doneCheck({
    check: task.check.trim() !== "" ? task.check : project.check,
    checkFast: project.check_fast ?? "",
    mainBranch: project.main_branch,
  });
  const res = await (deps.check ?? runCheck)(taskWorktree(project.path, task.id), command, { kind });

  // владелец мог передвинуть задачу, пока шла проверка: применяем только к той же паузе
  const fresh = getTask(db, pid, task.id);
  if (!fresh || fresh.status !== "hold" || (fresh.hold_reason ?? "") !== undo.hold_reason) {
    throw new BoardError("conflict", `${task.id}: пауза изменилась, пока шла проверка — решение не применено`);
  }

  if (res.ok) {
    board.closeByRule(pid, task.id, { note: "повтор проверки прошёл" });
    const text = `автопилот: повтор проверки прошёл, задача закрыта по правилу — ${d.reason}`;
    board.note(pid, task.id, AUTOPILOT_WHO, text);
    return { text, undo };
  }

  const failed = res.failed ?? [];
  const nested = nestedSandboxFailures(res.output, failed);
  if (nested) {
    const fix = ensureFixTask(deps, task, nested, res.output);
    if (fix.created) undo.fix_task_id = fix.id;
    board.closeByRule(pid, task.id, { note: `в песочнице падает только из-за вложенной песочницы: ${nested.join("; ")} — починка ${fix.id}` });
    const text = `автопилот: в песочнице падает только из-за вложенной песочницы, задача закрыта по правилу; ${fix.created ? "создана задача-починка" : "заметка в открытую починку"} ${fix.id} — ${d.reason}`;
    board.note(pid, task.id, AUTOPILOT_WHO, text);
    return { text, undo };
  }

  undo.status = "new";
  const tail = failTail(res.output);
  board.note(pid, task.id, AUTOPILOT_WHO, `проверка падает — почини${tail ? `: ${tail}` : ""}`);
  board.resume(pid, task.id);
  const text = `автопилот: проверка падает, задача возвращена исполнителю — ${d.reason}`;
  return { text, undo };
}

function parseUndo(u: unknown): RecheckUndo {
  const o = u as Partial<RecheckUndo> | null;
  if (!o || typeof o !== "object" || typeof o.task_id !== "string" || (o.status !== "done" && o.status !== "new") || typeof o.hold_reason !== "string") {
    throw new BoardError("bad_request", "нет данных для отмены");
  }
  return o as RecheckUndo;
}

/**
 * Отмена решения: закрытая задача ещё не влита — снова hold с прежней причиной и видом, созданная починка — в old,
 * если не взята; влита — conflict. Возврат исполнителю отменяется, пока задача в new и не взята.
 */
export function undoRecheck(deps: Pick<ActRecheckDeps, "db" | "board">, action: { project_id: number; undo: unknown }): { text: string } {
  const { db, board } = deps;
  const pid = action.project_id;
  const u = parseUndo(action.undo);
  const task = getTask(db, pid, u.task_id);
  if (!task) throw new BoardError("not_found", `${u.task_id} не найдена`);
  if (u.status === "done") {
    if (task.status !== "done") throw new BoardError("conflict", `${u.task_id} уже в ${task.status} — отменить решение нельзя`);
    if (isMerged(task)) throw new BoardError("conflict", `${u.task_id} уже влита — отменить решение нельзя`);
  } else if (task.status !== "new" || task.owner) {
    throw new BoardError("conflict", `${u.task_id} уже ${task.status === "new" ? `взята ${task.owner}` : `в ${task.status}`} — отменить решение нельзя`);
  }
  let text = "автопилот: решение отменено владельцем";
  if (u.fix_task_id) {
    const fix = getTask(db, pid, u.fix_task_id);
    if (fix && fix.status === "new" && !fix.owner) {
      board.note(pid, fix.id, AUTOPILOT_WHO, text);
      board.archive(pid, fix.id, "решение автопилота отменено владельцем", AUTOPILOT_WHO);
    } else if (fix && fix.status !== "old") {
      text += `; починка ${fix.id} уже взята — оставлена`;
    }
  }
  // заметка до паузы: последним событием остаётся пауза, и пункт «Ждёт меня» прежнего вида
  board.note(pid, task.id, AUTOPILOT_WHO, text);
  if (u.question) board.ask(pid, task.id, u.question);
  else board.hold(pid, task.id, u.hold_reason || "решение автопилота отменено", u.hold_source ?? "auto");
  return { text };
}
