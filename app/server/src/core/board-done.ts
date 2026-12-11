import { isDocArea, type LensFinding, type Task, type Workflow } from "@sheberhana/shared";
import type { CheckResult } from "../runner/check.ts";
import { chainLensesFor } from "./lenses.ts";
import { getProject } from "../db/projects.ts";
import { getTask, getTaskDetail, listTasks } from "../db/tasks.ts";
import { BoardError } from "./errors.ts";
import { CHAIN_LINK_NOTE, chainMiddle, isHumanTask } from "./rules.ts";
import { reportOk } from "./review.ts";
import { dodMissing } from "./taskfile.ts";
import { WORKFLOW_PATH, hookTail, protectedHits } from "./workflow.ts";
import type { HookResult } from "./workflow.ts";
import { failSummary, failTail } from "./board-text.ts";
import type { BoardCore } from "./board-core.ts";

// Операция done доски: проверки до транзакции (правила процесса, чистота, check), переход — одной транзакцией после.

export interface DoneGuards {
  isClean(): Promise<boolean>;
  check(): Promise<CheckResult>;
  /**
   * Правила процесса из WORKFLOW.md главной ветки (core/workflow.ts). Нет поля или null — правил нет, как раньше.
   * Порядок при закрытии: DoD отмечен → нет незакоммиченного → защищённые пути не тронуты → after_done → check.
   */
  rules?(): Promise<DoneRules | null>;
  /**
   * В ветке задачи есть коммиты относительно главной. Нужен задаче на доверии (без галочки «Тесты»): done требует
   * только коммит и чистое дерево. Нет поля — не проверяется (ручной done через API).
   */
  committed?(): Promise<boolean>;
  /**
   * Подзадача эпика в живой сессии: влить ветку эпика в рабочую копию задачи (merge) и прогнать check_fast.
   * Зовётся до остальных проверок. ok=false — конфликт или падение: done отказывает, задача остаётся в work.
   * Нет поля — не эпик (или ручной done через API): поведение прежнее.
   */
  syncEpic?(): Promise<{ ok: boolean; output: string }>;
}

export interface DoneRules {
  workflow: Workflow;
  /** Ошибки разбора WORKFLOW.md: при закрытии пишутся в журнал (разобранная часть действует). */
  errors?: string[];
  /** Файлы, изменённые в ветке задачи относительно главной. */
  changed(): Promise<string[]>;
  /** Запуск хука в рабочей копии (тот же предел, что у setup). */
  hook(command: string): Promise<HookResult>;
}

export interface DoneOptions {
  force?: boolean;
  review: boolean;
  guards: DoneGuards;
  /**
   * Закрывает исполнитель сервиса, который сам запустит линзы: сложная задача (по порогу проекта, при непустых
   * review_lenses) уходит в review/done с флагом lenses_pending — проверка и слияние ждут итога линз.
   * Нет — как раньше (ручной `sheber done` через API).
   */
  lenses?: boolean;
}

export interface LensesOutcome {
  /** Находки, привязанные к строкам диффа. */
  findings: LensFinding[];
  /** Заметки раунда: линза не дала ответа, отброшенные находки. */
  notes: string[];
}

export interface DoneResult {
  task: Task;
  check: string;
}

/** Запись журнала о закрытии задачи на доверии. */
export const TRUSTED_NOTE = "готово (задача на доверии: проверка check не запускалась)";

/** Запись журнала о закрытии документной задачи: check не гоняется, решает владелец. */
export const DOC_NOTE = "готово (документ ждёт владельца: проверка check не запускалась)";

/** Запись журнала о закрытии задачи без коммитов сверх основной ветки: слияния нет, задача сразу влита. */
export const EMPTY_NOTE = "готово: изменений нет — коммитов сверх основной ветки нет, задача считается влитой без слияния";

// Долгие проверки (isClean, check) идут до транзакции, переход — после, с повторной проверкой статуса.
export async function doneOp(core: BoardCore, projectId: number, id: string, opts: DoneOptions): Promise<DoneResult> {
  const { db, op, needProject, openChildrenError, move } = core;
  const notWork = `${id} не в work/ — закрыть можно только задачу в работе`;
  const detail = (() => {
    needProject(projectId);
    const d = getTaskDetail(db, projectId, id);
    if (!d) throw new BoardError("not_found", `${id} не найдена`);
    return d;
  })();
  if (detail.status !== "work") throw new BoardError("conflict", notWork);
  if (isHumanTask(detail)) throw new BoardError("conflict", `${id} — задача для человека: закрывается кнопкой «Готово» (done-human)`);
  const early = openChildrenError(projectId, id);
  if (early) throw early;
  if (!opts.force && opts.guards.syncEpic) {
    const sync = await opts.guards.syncEpic();
    if (!sync.ok) {
      const tail = failTail(sync.output);
      op((log) => {
        const t = getTask(db, projectId, id);
        if (!t || t.status !== "work") throw new BoardError("conflict", notWork);
        const summary = failSummary(sync.output);
        log.event(projectId, id, "sheber", `закрытие отклонено: ветку эпика не удалось свести с веткой задачи${summary ? ` — ${summary}` : ""}`, "note");
        log.changed(t);
      });
      const head = `${id} не закрыта: ветка большой задачи не сведена с веткой задачи (конфликт слияния или падение быстрой проверки). Разберись в ветке задачи и повтори done, либо sheber hold с причиной`;
      throw new BoardError("conflict", tail ? `${head}\n${failTail(sync.output)}` : head);
    }
  }
  let note: string;
  let output = "";
  let flaky: string[] = [];
  let emptyDone = false;
  // документная задача (TEXT, MARKETING): check не гоняется даже при галочке, закрытие всегда ждёт владельца в review
  const docTask = isDocArea(detail.area);
  const strictTests = detail.strict_tests === true && !docTask;
  if (!opts.force && !strictTests) {
    // задача на доверии (решение владельца 09.12.2026): без «Итога», критериев, WORKFLOW и проверки check —
    // только чистое дерево и коммит в ветке
    if ((await opts.guards.isClean()) === false) {
      throw new BoardError("conflict", `${id}: есть незакоммиченные изменения — сначала git commit`);
    }
    if (!docTask && opts.guards.committed && (await opts.guards.committed()) === false) {
      // решение владельца 11.12.2026: без коммитов сверх основной ветки сливать нечего — сразу влита, мимо очереди
      emptyDone = true;
      note = EMPTY_NOTE;
    } else {
      note = docTask ? DOC_NOTE : TRUSTED_NOTE;
    }
  } else if (!opts.force) {
    if (!reportOk(detail.body)) {
      throw new BoardError(
        "conflict",
        `${id} не закрыта: в файле задачи заполни раздел «Итог» и отметь [x] выполненные «Критерии готовности» (правь файл инструментом правки, не скриптом). Критерий о том, что проверка проходит, тоже отметь: done прогонит её сам и не закроет задачу, если она не проходит`,
      );
    }
    // отказ по правилам: запись в журнале своей транзакцией, ошибка — после неё
    const refuse = (journal: string, message: string): never => {
      op((log) => {
        const t = getTask(db, projectId, id);
        if (!t || t.status !== "work") throw new BoardError("conflict", notWork);
        log.event(projectId, id, "sheber", journal, "note");
        log.changed(t);
      });
      throw new BoardError("conflict", message);
    };
    let rules: DoneRules | null = null;
    try {
      rules = opts.guards.rules ? await opts.guards.rules() : null;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      refuse(
        `закрытие отклонено: не удалось прочитать правила ${WORKFLOW_PATH} — ${hookTail(why)}`,
        `${id} не закрыта: не удалось прочитать правила процесса ${WORKFLOW_PATH} из главной ветки: ${why}`,
      );
    }
    const wf = rules?.workflow;
    if (rules?.errors && rules.errors.length > 0) {
      // ошибки разбора не отказ (разобранная часть действует), но и не молча: в журнал закрытия
      const errs = rules.errors;
      op((log) => {
        const t = getTask(db, projectId, id);
        if (!t || t.status !== "work") throw new BoardError("conflict", notWork);
        log.event(projectId, id, "sheber", `${WORKFLOW_PATH} с ошибками разбора — неразобранные правила не действуют: ${hookTail(errs.join("\n"), 10)}`, "note");
        log.changed(t);
      });
    }
    if (wf && wf.done.length > 0) {
      const missing = dodMissing(detail.body, wf.done);
      if (missing.length > 0) {
        throw new BoardError(
          "conflict",
          `${id} не закрыта: в «Критериях готовности» не отмечены [x] пункты определения готовности проекта (${WORKFLOW_PATH}): ${missing.join("; ")}`,
        );
      }
    }
    if ((await opts.guards.isClean()) === false) {
      throw new BoardError("conflict", `${id}: есть незакоммиченные изменения — сначала git commit`);
    }
    const checkProtected = async (r: DoneRules, w: Workflow, afterHook: boolean) => {
      if (w.protected.length === 0) return;
      const by = afterHook ? " после хука after_done" : "";
      let changed: string[] = [];
      try {
        changed = await r.changed();
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        refuse(
          `закрытие отклонено: не удалось сверить защищённые пути${by} (${WORKFLOW_PATH}) — ${hookTail(why)}`,
          `${id} не закрыта: не удалось получить изменённые файлы ветки для проверки защищённых путей (${WORKFLOW_PATH}): ${why}`,
        );
      }
      const hits = protectedHits(changed, w.protected);
      if (hits.length > 0) {
        const list = hits.slice(0, 10).join(", ") + (hits.length > 10 ? ` и ещё ${hits.length - 10}` : "");
        refuse(
          `закрытие отклонено: изменены защищённые пути${by} (${WORKFLOW_PATH}): ${list}`,
          `${id} не закрыта: изменены защищённые пути проекта${by} (${WORKFLOW_PATH}, protected) — их не меняет ни один scope: ${list}. Верни эти файлы как в главной ветке и закоммить, либо sheber hold с причиной`,
        );
      }
    };
    if (rules && wf) await checkProtected(rules, wf, false);
    if (rules && wf && wf.hooks.after_done.trim() !== "") {
      const h = await rules.hook(wf.hooks.after_done);
      if (!h.ok) {
        const tail = hookTail(h.output);
        refuse(
          `закрытие отклонено: хук after_done не прошёл${tail ? ` — ${tail}` : ""}`,
          `${id} не закрыта: хук after_done из ${WORKFLOW_PATH} не прошёл${h.output ? `\n${failTail(h.output)}` : ""}`,
        );
      }
      // хук мог изменить файлы или закоммитить: снова чистота рабочей копии и защищённые пути, затем check
      if ((await opts.guards.isClean()) === false) {
        refuse(
          "закрытие отклонено: хук after_done оставил незакоммиченные изменения",
          `${id} не закрыта: хук after_done из ${WORKFLOW_PATH} оставил незакоммиченные изменения в рабочей копии — проверь, что он меняет, закоммить или верни файлы`,
        );
      }
      await checkProtected(rules, wf, true);
    }
    const res = await opts.guards.check();
    output = res.output;
    if (!res.ok) {
      // начало обоих текстов прежнее: вид события и старые разборы опираются на него
      const summary = failSummary(res.output);
      const tail = failTail(res.output);
      // запись об отказе должна остаться в журнале: своя транзакция, ошибка — после неё
      op((log) => {
        const t = getTask(db, projectId, id);
        if (!t || t.status !== "work") throw new BoardError("conflict", notWork);
        const text = "закрытие отклонено: проверка из поля check не прошла";
        log.event(projectId, id, "sheber", summary ? `${text} — ${summary}` : text, "check_failed");
        log.changed(t);
      });
      const head = `${id} не закрыта. Почини и повтори, либо sheber hold с причиной`;
      throw new BoardError("conflict", tail ? `${head}\nПроверка не прошла, конец её вывода:\n${tail}` : head);
    }
    note = "готово, проверка check прошла";
    flaky = res.flaky ?? [];
  } else {
    note = "готово (закрыто без проверки, FORCE)";
  }
  const task = op((log) => {
    const cur = getTask(db, projectId, id);
    if (!cur) throw new BoardError("not_found", `${id} не найдена`);
    if (cur.status !== "work") throw new BoardError("conflict", notWork);
    const open = openChildrenError(projectId, id);
    if (open) throw open;
    if (strictTests && !opts.force && cur.check === "") note = "готово (поля check нет, автоматически не проверялось)";
    // барьер линз: статус прежний (review/done), но проверка и слияние ждут итога — флаг lenses_pending;
    // режим цепочки: промежуточное звено без линз, конец цепочки — со сложностью всей стопки
    // проект читаем до правил цепочки: чтение заполняет флаг chain_mode (после рестарта он пуст)
    const project = getProject(db, projectId)!;
    const all = listTasks(db, projectId);
    const middle = chainMiddle(cur, all);
    const lenses = opts.lenses && !emptyDone ? chainLensesFor(project, cur, all) : [];
    const pending = { lenses_pending: lenses.length > 0 };
    let t: Task;
    if (emptyDone && !opts.force && !strictTests) {
      t = move(projectId, id, ["work"], { status: "done", merged: "-", lenses_pending: false }, notWork);
    } else if (opts.review || docTask) {
      t = move(projectId, id, ["work"], { status: "review", reviewer: "", ...pending }, notWork);
      note = `готово, ждёт проверки${note.slice("готово".length)}`;
    } else {
      t = move(projectId, id, ["work"], { status: "done", ...pending }, notWork);
    }
    log.event(projectId, id, t.owner || "?", note, opts.review || docTask ? "to_review" : "done");
    if (flaky.length) log.event(projectId, id, "sheber", `нестабильные тесты: ${flaky.join("; ")} — прошли при отдельном повторе, повтор всей проверки прошёл`, "note");
    if (lenses.length > 0) {
      const next = opts.review ? "проверка" : "слияние";
      log.event(projectId, id, "sheber", `идут линзы: ${lenses.join(", ")} — ${next} ждёт их итога`, "note");
    }
    if (middle) log.event(projectId, id, "sheber", CHAIN_LINK_NOTE, "note");
    log.changed(t);
    return t;
  });
  return { task, check: output };
}
