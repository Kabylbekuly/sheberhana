import { isTrusted } from "@sheberhana/shared";
import type { Task } from "@sheberhana/shared";
import { findingLines, isBlocking, lensReturnSection, withLensSummary } from "./lenses.ts";
import { getTaskDetail, listTasks, updateTask } from "../db/tasks.ts";
import type { TaskPatch } from "../db/tasks.ts";
import { BoardError } from "./errors.ts";
import { judgeBlocker, pickReview, rejectOutcome, reviewTakeBlocker } from "./review.ts";
import { countedReturns } from "./board-counts.ts";
import { LENS_WHO } from "./board-text.ts";
import { needsVerifier, withVerifyNotes } from "./verify-agent.ts";
import type { BoardCore } from "./board-core.ts";
import type { LensesOutcome } from "./board-done.ts";

// Операции проверки доски: взять на проверку, одобрить, вернуть, итог линз. Каждая — одна транзакция (core.op).

export function reviewTakeOp(core: BoardCore, projectId: number, agent: string, opts: { id?: string; area?: string } = {}): Task | null {
  const { db, op, needText, needProject, needTask, reviewError, move } = core;
  return op((log) => {
    needText(agent, "использование: sheber review ИМЯ [AREA|ID]");
    needProject(projectId);
    let task: Task | null;
    if (opts.id) {
      task = needTask(projectId, opts.id);
      const why = reviewTakeBlocker(task, agent);
      if (why) throw reviewError(task, why);
    } else {
      task = pickReview(listTasks(db, projectId, { status: ["review"] }), agent, opts.area);
      if (!task) return null;
    }
    const t = move(projectId, task.id, ["review"], { reviewer: agent }, `${task.id} нет в review/`);
    log.event(projectId, t.id, agent, "взял на проверку", "review_take");
    log.changed(t);
    return t;
  });
}

export function approveOp(core: BoardCore, projectId: number, id: string, agent: string, text?: string): Task {
  const { op, needText, needTask, reviewError, openChildrenError, move } = core;
  return op((log) => {
    needText(agent, 'использование: sheber approve ID ИМЯ ["комментарий"]');
    const task = needTask(projectId, id);
    const why = judgeBlocker(task, agent);
    if (why) throw reviewError(task, why);
    const open = openChildrenError(projectId, id);
    if (open) throw open;
    const t = move(projectId, id, ["review"], { status: "done", reviewer: agent }, `${id} нет в review/`);
    log.event(projectId, id, agent, `ОДОБРЕНО: ${text && text.trim() !== "" ? text : "без замечаний"}`, "approve");
    log.changed(t);
    return t;
  });
}

export function rejectOp(core: BoardCore, projectId: number, id: string, agent: string, text: string, max = 2): Task {
  const { db, op, needText, needTask, reviewError, move } = core;
  return op((log) => {
    needText(agent, 'использование: sheber reject ID ИМЯ "замечания" (замечания обязательны)');
    needText(text, 'использование: sheber reject ID ИМЯ "замечания" (замечания обязательны)');
    if (!Number.isInteger(max) || max < 0) {
      throw new BoardError("bad_request", `SHEBER_REVIEW_MAX должен быть целым числом, а не «${max}»`);
    }
    const task = needTask(projectId, id);
    const why = judgeBlocker(task, agent);
    if (why) throw reviewError(task, why);
    // проверка другим агентом — ровно один круг без паузы и предела; замечания остаются в теле задачи
    // задача на доверии — без предела возвратов: пауза по пределу только у задач с галочками строгости
    const verify = needsVerifier(task);
    const out = verify
      ? { returns: task.returns + 1, to: "new" as const, counted: 0 }
      : rejectOutcome(task.returns, isTrusted(task) ? Number.POSITIVE_INFINITY : max, countedReturns(db, projectId, task));
    const patch: TaskPatch = { status: out.to, owner: "", reviewer: "", returns: out.returns };
    if ("holdReason" in out && out.holdReason) patch.hold_reason = out.holdReason;
    if (verify) patch.body = withVerifyNotes(getTaskDetail(db, projectId, id)!.body, agent, text);
    const t = move(projectId, id, ["review"], patch, `${id} нет в review/`);
    log.event(projectId, id, agent, `ВОЗВРАЩЕНА С ПРОВЕРКИ: ${text}`, "reject");
    if (out.to === "hold") {
      log.event(
        projectId,
        id,
        "sheber",
        `HOLD: проверка вернула ${out.counted} раз (SHEBER_REVIEW_MAX=${max}) — нужно решение человека`,
        "hold_auto",
      );
    }
    log.changed(t);
    return t;
  });
}

/**
 * Итог линз по задаче с флагом lenses_pending. Находки строже minor — один возврат исполнителю: замечания к строкам
 * в описании и в журнале (событие reject, правило SHEBER_REVIEW_MAX — как у возврата с проверки). Только minor
 * или ничего — заметка, флаг снят, задача идёт дальше (на проверку или к слиянию). Находки сохраняются для сайта.
 * Задачу успели передвинуть (пауза, возврат) — только снять флаг и сохранить находки.
 */
export function lensesDoneOp(core: BoardCore, projectId: number, id: string, outcome: LensesOutcome, max = 2): Task {
  const { db, now, op, needTask, move } = core;
  return op((log) => {
    const task = needTask(projectId, id);
    const findings = outcome.findings;
    const base: TaskPatch = { lenses_pending: false, lens_findings: findings, updated: now() };
    for (const n of outcome.notes) log.event(projectId, id, LENS_WHO, n, "note");
    const blocking = findings.filter(isBlocking);
    const minor = findings.filter((f) => !isBlocking(f));
    const moving = task.lenses_pending && (task.status === "review" || task.status === "done") && blocking.length > 0;
    if (!moving) {
      const proceeding = task.lenses_pending && (task.status === "review" || task.status === "done");
      // оставшиеся minor — в «Итог» тела задачи (авторский текст цел, повтор не дублирует); перемещённую задачу не трогаем
      if (proceeding && minor.length > 0) {
        base.body = withLensSummary(getTaskDetail(db, projectId, id)?.body ?? "", minor);
      }
      const t = updateTask(db, projectId, id, base);
      let text: string;
      if (!task.lenses_pending || (task.status !== "review" && task.status !== "done")) {
        text = `линзы закончили, но задача уже ${task.status}: находок ${findings.length}`;
      } else if (minor.length > 0) {
        text = [`линзы: только мелкие замечания (${minor.length}) — задача идёт дальше`, ...findingLines(minor)].join("\n");
      } else {
        text = "линзы: замечаний нет — задача идёт дальше";
      }
      log.event(projectId, id, LENS_WHO, text, "note");
      log.changed(t);
      return t;
    }
    const out = rejectOutcome(task.returns, max, countedReturns(db, projectId, task));
    const detail = getTaskDetail(db, projectId, id)!;
    const body = `${detail.body.replace(/\s+$/, "")}\n\n${lensReturnSection(out.returns, blocking)}`;
    const patch: TaskPatch = { ...base, status: out.to, owner: "", reviewer: "", returns: out.returns, body };
    if (out.holdReason) patch.hold_reason = out.holdReason;
    const t = move(projectId, id, [task.status], patch, `${id}: задачу успели передвинуть, пока шли линзы`);
    const head = `ВОЗВРАЩЕНА С ПРОВЕРКИ: линзы нашли замечания строже minor (${blocking.length}${minor.length ? `, ещё мелких ${minor.length}` : ""})`;
    log.event(projectId, id, LENS_WHO, [head, ...findingLines(findings)].join("\n"), "reject");
    if (out.to === "hold") {
      log.event(projectId, id, "sheber", `HOLD: проверка вернула ${out.counted} раз (SHEBER_REVIEW_MAX=${max}) — нужно решение человека`, "hold_auto");
    }
    log.changed(t);
    return t;
  });
}
