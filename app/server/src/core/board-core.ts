import type { DatabaseSync } from "node:sqlite";
import { COMPLEXITY_LABEL, QUESTION_OPTIONS_MAX } from "@sheberhana/shared";
import type { ComplexityEstimateRequest, Task, TaskEvent, TaskEventKind, TaskStatus } from "@sheberhana/shared";
import { withTx } from "../db/tx.ts";
import { getProject } from "../db/projects.ts";
import { addEvent, getTask, listTasks, updateTask, updateTaskIf } from "../db/tasks.ts";
import type { TaskPatch } from "../db/tasks.ts";
import { BoardError } from "./errors.ts";
import type { EventBus } from "./bus.ts";
import { depsMessage, depsState, humanTaskMessage, isHumanTask, scopeConflict } from "./rules.ts";
import { nowMinute } from "./time.ts";
import type { JevEstimator } from "../routing/jev.ts";
import { PR_PIN_MIN, askReason, oneLine } from "./board-text.ts";
import type { AskInput } from "./board-text.ts";
import { holdOptions } from "./hold-options.ts";
import { guessQuestion } from "../overview/attention-sql.ts";

// Ядро доски: база, шина, время и общие помощники операций (createBoard и модули board-*.ts).
// Каждая операция — одна транзакция (op); события уходят на шину только после успешного COMMIT.

export interface BoardDeps {
  db: DatabaseSync;
  bus: EventBus;
  now?: () => string;
  /** Оценка сложности моделью Jev: уточняет автоматическую оценку формулой после создания задачи. */
  jev?: JevEstimator | undefined;
}

export interface Logger {
  event(projectId: number, taskId: string, who: string, text: string, kind: TaskEventKind, runId?: number): TaskEvent;
  changed(task: Task): void;
}

export const ALL_BUT_OLD: TaskStatus[] = ["draft", "new", "work", "review", "hold", "done"];

export type BoardCore = ReturnType<typeof createBoardCore>;

export function createBoardCore(deps: BoardDeps) {
  const { db, bus } = deps;
  const now = deps.now ?? (() => nowMinute());

  // Одна операция: транзакция, затем события на шину — только после успешного COMMIT.
  function op<T>(fn: (log: Logger) => T): T {
    const events: { projectId: number; event: TaskEvent }[] = [];
    const changed = new Map<string, Task>();
    const log: Logger = {
      event(projectId, taskId, who, text, kind, runId) {
        const event = addEvent(db, projectId, taskId, now(), who, text, kind, runId);
        events.push({ projectId, event });
        return event;
      },
      changed(task) {
        changed.set(`${task.project_id}\u0000${task.id}`, task);
      },
    };
    const result = withTx(db, () => fn(log));
    flush(events, changed);
    return result;
  }

  function flush(events: { projectId: number; event: TaskEvent }[], changed: Map<string, Task>): void {
    for (const { projectId, event } of events) {
      bus.emit({ type: "task.event", project_id: projectId, task_id: event.task_id, event });
    }
    for (const task of changed.values()) bus.emit({ type: "task.changed", project_id: task.project_id, task });
  }

  function needProject(projectId: number): void {
    if (!getProject(db, projectId)) throw new BoardError("not_found", `Проект ${projectId} не найден`);
  }

  function needTask(projectId: number, id: string): Task {
    needProject(projectId);
    const t = getTask(db, projectId, id);
    if (!t) throw new BoardError("not_found", `${id} не найдена`);
    return t;
  }

  function needHuman(projectId: number, id: string): Task {
    const t = needTask(projectId, id);
    if (!isHumanTask(t)) throw new BoardError("conflict", `${id} — задача для исполнителя-агента, не для человека`);
    return t;
  }

  function needText(value: string | undefined, usage: string): string {
    if (value === undefined || value.trim() === "") throw new BoardError("bad_request", usage);
    return value;
  }

  // Смена статуса с ожидаемым статусом: если задачу успели передвинуть — conflict.
  function move(projectId: number, id: string, expect: TaskStatus[], patch: TaskPatch, message: string): Task {
    const t = updateTaskIf(db, projectId, id, expect, { ...patch, updated: now() });
    if (!t) throw new BoardError("conflict", message);
    return t;
  }

  /**
   * Возврат PR закреплён за прежним исполнителем лишь на время: если тот переименован, удалён или не возобновился
   * за PR_PIN_MIN минут, задачу может взять любой — иначе она навсегда осталась бы в new.
   */
  function prPinned(task: Task, agent: string): boolean {
    if (!task.pr_return_owner || task.pr_return_owner === agent) return false;
    const since = Date.parse(task.updated.replace(" ", "T"));
    const at = Date.parse(now().replace(" ", "T"));
    return !(Number.isFinite(since) && Number.isFinite(at) && at - since >= PR_PIN_MIN * 60_000);
  }

  function takeIn(projectId: number, task: Task, agent: string, force: boolean, log: Logger): Task {
    const id = task.id;
    if (task.status === "draft") {
      throw new BoardError("conflict", `${id} — черновик, lead ещё заполняет её (sheber ready ${id}, когда готова)`);
    }
    if (task.status !== "new") throw new BoardError("conflict", `${id} нет в new/ (уже взята или не существует)`);
    const human = humanTaskMessage(task);
    if (human) throw new BoardError("conflict", human);
    if (!force && prPinned(task, agent)) {
      throw new BoardError("conflict", `${id}: исправления PR закреплены за ${task.pr_return_owner}`);
    }
    const all = listTasks(db, projectId);
    const deps = depsMessage(task, depsState(task, all));
    if (deps) throw new BoardError("conflict", deps);
    const clash = scopeConflict(task, all);
    if (clash && !force) {
      throw new BoardError(
        "conflict",
        `${id} пересекается по scope с ${clash} (в работе или закрыта, но не влита — sheber merge). FORCE=1 — взять всё равно`,
      );
    }
    const t = move(projectId, id, ["new"], { status: "work", owner: agent }, `${id} уже забрали`);
    log.event(projectId, id, agent, "взял в работу", "take");
    log.changed(t);
    return t;
  }

  // Родитель для задачи id: существует, того же проекта, не сама задача и не её потомок, глубина не больше двух.
  function checkParent(projectId: number, id: string, parentId: string): Task {
    if (parentId === id) throw new BoardError("bad_request", `${id} не может быть родителем самой себя`);
    const parent = getTask(db, projectId, parentId);
    if (!parent) throw new BoardError("bad_request", `родитель ${parentId} не найден в этом проекте`);
    let up = parent.parent_id;
    for (let i = 0; up !== undefined && i < 50; i++) {
      if (up === id) throw new BoardError("bad_request", `цикл: ${id} — предок ${parentId}, родителем её сделать нельзя`);
      up = getTask(db, projectId, up)?.parent_id;
    }
    if (parent.parent_id !== undefined) {
      throw new BoardError(
        "bad_request",
        `${parentId} сама подзадача ${parent.parent_id}: у подзадачи не бывает своих подзадач (не больше двух уровней)`,
      );
    }
    return parent;
  }

  // Незакрытые подзадачи (не done и не архивные) — мешают закрыть родителя.
  function openChildrenError(projectId: number, id: string): BoardError | null {
    const open = listTasks(db, projectId, { parent: id }).filter((c) => c.status !== "done" && c.status !== "old");
    if (open.length === 0) return null;
    return new BoardError(
      "conflict",
      `${id} нельзя закрыть: есть незакрытые подзадачи — ${open.map((c) => `${c.id} (${c.status})`).join(", ")}`,
    );
  }

  function parentEvent(projectId: number, parentId: string, text: string, log: Logger): void {
    if (!getTask(db, projectId, parentId)) return;
    updateTask(db, projectId, parentId, { updated: now() });
    log.event(projectId, parentId, "lead", text, "note");
    log.changed(getTask(db, projectId, parentId)!);
  }

  function reviewError(task: Task, message: string): BoardError {
    return new BoardError(task.status === "review" && !task.lenses_pending ? "forbidden" : "conflict", message);
  }

  function getQuestion(projectId: number, id: string): AskInput | null {
    const row = db.prepare("SELECT question, options FROM task_questions WHERE project_id = ? AND task_id = ?").get(projectId, id) as
      | { question: string; options: string }
      | undefined;
    if (row) return { question: row.question, options: JSON.parse(row.options) as string[] };
    const task = getTask(db, projectId, id);
    if (task?.status !== "hold") return null;
    let reason = task.hold_reason ?? "";
    if (reason === "") {
      const ev = db
        .prepare(
          `SELECT text FROM task_events
           WHERE project_id = ? AND task_id = ?
             AND (kind IN ('hold', 'hold_owner', 'hold_auto') OR (kind = '' AND instr(text, 'HOLD: ') = 1))
           ORDER BY id DESC LIMIT 1`,
        )
        .get(projectId, id) as { text: string } | undefined;
      reason = (ev?.text ?? "").replace(/^HOLD: /, "");
    }
    const options = holdOptions(reason);
    return options.length ? { question: guessQuestion(reason) ?? reason, options } : null;
  }

  /** details вопроса паузы (пояснение или JSON служебного вопроса); вопроса нет — пустая строка. */
  function getQuestionDetails(projectId: number, id: string): string {
    const row = db.prepare("SELECT details FROM task_questions WHERE project_id = ? AND task_id = ?").get(projectId, id) as
      | { details: string }
      | undefined;
    return row?.details ?? "";
  }

  function dropQuestion(projectId: number, id: string): void {
    db.prepare("DELETE FROM task_questions WHERE project_id = ? AND task_id = ?").run(projectId, id);
  }

  // Новая пауза заменяет вопрос прежней; ask — вопрос этой паузы (sheber ask и вопрос о разрешении команды), details — к нему.
  function holdIn(
    projectId: number,
    id: string,
    reason: string,
    source: "agent" | "owner" | "auto",
    ask: AskInput | null,
    log: Logger,
    details = "",
  ): Task {
    needText(reason, 'использование: sheber hold ID "причина"');
    const task = needTask(projectId, id);
    if (task.status === "old") throw new BoardError("conflict", `${id} в архиве — ставить на паузу нельзя`);
    const t = move(projectId, id, ALL_BUT_OLD, { status: "hold", hold_reason: reason }, `${id} в архиве`);
    dropQuestion(projectId, id);
    if (ask) {
      db.prepare("INSERT INTO task_questions (project_id, task_id, question, options, details, created) VALUES (?, ?, ?, ?, ?, ?)").run(
        projectId,
        id,
        ask.question,
        JSON.stringify(ask.options),
        details,
        now(),
      );
    }
    const kind = source === "owner" ? "hold_owner" : source === "auto" ? "hold_auto" : "hold";
    // паузу владельца ставит владелец, а не исполнитель, державший задачу
    log.event(projectId, id, source === "owner" ? "owner" : t.owner || "lead", `HOLD: ${reason}`, kind);
    log.changed(t);
    return t;
  }

  function askIn(projectId: number, id: string, input: AskInput, log: Logger, details = ""): Task {
    const question = oneLine(input.question);
    const options = input.options.map(oneLine).filter((o) => o !== "");
    needText(question, 'использование: sheber ask ID "вопрос" ["вариант 1" … до 4]');
    if (options.length > QUESTION_OPTIONS_MAX) {
      throw new BoardError("bad_request", `вариантов не больше ${QUESTION_OPTIONS_MAX}, а их ${options.length}`);
    }
    return holdIn(projectId, id, askReason({ question, options }), "agent", { question, options }, log, details);
  }

  function resumeIn(projectId: number, id: string, log: Logger): Task {
    const task = needTask(projectId, id);
    if (task.status !== "hold") throw new BoardError("conflict", `${id} нет в hold/`);
    const t = move(projectId, id, ["hold"], { status: "new", owner: "", hold_reason: "" }, `${id} нет в hold/`);
    dropQuestion(projectId, id);
    log.event(projectId, id, "lead", "снята с hold, вернулась в new", "resume");
    log.changed(t);
    return t;
  }

  // Ответ владельца ушёл в живую сессию агента (core/live-registry.ts): процесс жив и продолжит ту же работу,
  // поэтому задача не в new, а сразу снова в work за тем же исполнителем.
  function liveResumeIn(projectId: number, id: string, agent: string, log: Logger): Task {
    const task = needTask(projectId, id);
    if (task.status !== "hold") throw new BoardError("conflict", `${id} нет в hold/`);
    const t = move(projectId, id, ["hold"], { status: "work", owner: agent, hold_reason: "" }, `${id} нет в hold/`);
    dropQuestion(projectId, id);
    log.event(projectId, id, "sheber", `снята с hold: ответ передан в живую сессию ${agent}`, "resume");
    log.changed(t);
    return t;
  }

  // Уточнение автоматической сложности моделью Jev: ответ приходит после создания задачи,
  // поэтому меняем сложность, только если её всё ещё никто не задал руками и задача не взята в работу.
  async function refineComplexity(projectId: number, id: string, req: ComplexityEstimateRequest, jev: JevEstimator): Promise<void> {
    const est = await jev(req);
    if (!est) return;
    try {
      op((log) => {
        const cur = getTask(db, projectId, id);
        if (!cur || !cur.complexity_auto) return;
        const prev = cur.complexity ?? null;
        if (prev === est.level) {
          log.event(projectId, id, "sheber", `сложность подтверждена: ${est.reason}`, "note");
          return;
        }
        const t = updateTaskIf(db, projectId, id, ["draft", "new"], { complexity: est.level, updated: now() });
        if (!t) return;
        const label = prev ? COMPLEXITY_LABEL[prev] : "не задана";
        log.event(projectId, id, "sheber", `сложность уточнена: ${label} → ${est.reason}`, "note");
        log.changed(t);
      });
    } catch {
      // задачу могли удалить между созданием и ответом Jev — уточнять нечего
    }
  }

  return {
    db,
    bus,
    deps,
    now,
    op,
    flush,
    needProject,
    needTask,
    needHuman,
    needText,
    move,
    prPinned,
    takeIn,
    checkParent,
    openChildrenError,
    parentEvent,
    reviewError,
    getQuestion,
    getQuestionDetails,
    dropQuestion,
    holdIn,
    askIn,
    resumeIn,
    liveResumeIn,
    refineComplexity,
  };
}
