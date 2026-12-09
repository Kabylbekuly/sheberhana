import { formatReturnMessage, isTrusted } from "@sheberhana/shared";
import type { AnswerTask, CreateTask, ReturnTask } from "@sheberhana/shared";
import type { Task, TaskEvent, TaskStatus, UpdateTask } from "@sheberhana/shared";
import { getTaskDetail, listTasks, updateTask } from "../db/tasks.ts";
import type { TaskPatch } from "../db/tasks.ts";
import { BoardError } from "./errors.ts";
import { isMerged, pickNext } from "./rules.ts";
import { countEvents } from "./board-counts.ts";
import { OWNER_RETURN_HOLD, OWNER_RETURN_MAX, ownerAnswers, ownerReturnSection, parseAsk } from "./board-text.ts";
import type { AskInput } from "./board-text.ts";
import { parseAnswerIntent } from "./answer-intent.ts";
import { applyPermissionAnswer, parsePermissionDetails, permissionQuestion } from "./permission-request.ts";
import { createBoardCore } from "./board-core.ts";
import { getLive } from "./live-registry.ts";
import type { LiveHandle } from "./live-registry.ts";
import type { BoardDeps } from "./board-core.ts";
import { doneOp } from "./board-done.ts";
import type { DoneOptions, DoneResult, LensesOutcome } from "./board-done.ts";
import { approveOp, lensesDoneOp, rejectOp, reviewTakeOp } from "./board-review.ts";
import { verifySkipOp, verifyTakeOp } from "./board-verify.ts";
import { createOp, publishPlanDraftsOp, readyOp, removePlanDraftsOp, updateOp } from "./board-create.ts";
import { assignHumanOp, doneHumanOp, releaseHumanOp, takeHumanOp } from "./board-human.ts";
import { bounceOp, closeParentOp, markMergedOp, reapOp, returnFromPrOp, sendToReviewOp } from "./board-merge.ts";
import { answerPermissionByJudgeOp, closeByRuleOp } from "./board-auto.ts";
import type { CloseByRule, JudgeBy, PermissionJudgeAnswer } from "./board-auto.ts";

export { ASK_MARK, FAIL_SUMMARY_CHARS, FAIL_TAIL_CHARS, FAIL_TAIL_LINES, LENS_WHO, OWNER_RETURN_HOLD, OWNER_RETURN_MAX, PR_PIN_MIN } from "./board-text.ts";
export { askReason, encodeAsk, failSummary, failTail, idParts, isOwnerAnswer, ownerReturnSection, parseAsk, quoteExternal } from "./board-text.ts";
export type { AskInput } from "./board-text.ts";
export type { DoneGuards, DoneOptions, DoneResult, DoneRules, LensesOutcome } from "./board-done.ts";
export type { CloseByRule, JudgeBy, PermissionJudgeAnswer } from "./board-auto.ts";

// Операции доски над базой — те же правила, записи журнала и тексты, что у `cmd_*` в kit/sheber.
// Каждая операция — одна транзакция; git, процессы и запуск проверки приходят параметрами.
// Общее ядро (op, need*, move, пауза) — board-core.ts; создание и правка — board-create.ts; done — board-done.ts;
// проверка и линзы — board-review.ts; задачи для человека — board-human.ts; слияние и возвраты — board-merge.ts;
// выходы автопилота (судья и правила) — board-auto.ts.

export function createBoard(deps: BoardDeps) {
  const core = createBoardCore(deps);
  const { db, now, op, needProject, needTask, needText, move, prPinned, takeIn } = core;
  const { getQuestion, getQuestionDetails, dropQuestion, holdIn, askIn, resumeIn, liveResumeIn } = core;
  // Живая сессия задачи ждёт ответа: снятие паузы возвращает задачу в work за ней же, текст уходит после COMMIT
  const waitingLive = (projectId: number, id: string): LiveHandle | null => {
    const live = getLive(db, projectId, id);
    return live?.waitingAnswer() ? live : null;
  };

  // Общая часть ответа на паузу (answer и answerByJudge): проверка hold, выбор варианта, текст ответа.
  function resolveAnswer(projectId: number, id: string, input: AnswerTask): { reply: string; option: number | undefined } {
    const task = needTask(projectId, id);
    if (task.status !== "hold") throw new BoardError("conflict", `${id} нет в hold/ — отвечать не на что`);
    const text = (input.text ?? "").trim();
    let reply = text;
    let option = input.option;
    let hint = "";
    if (option === undefined && text !== "") {
      const guessed = parseAnswerIntent(text, getQuestion(projectId, id)?.options ?? []);
      if (guessed !== null) {
        option = guessed;
        hint = ` (понято из «${text}»)`;
      }
    }
    if (option !== undefined) {
      const options = getQuestion(projectId, id)?.options ?? [];
      const chosen = options[option - 1];
      if (chosen === undefined) {
        throw new BoardError(
          "bad_request",
          options.length === 0 ? `у вопроса ${id} нет вариантов — ответьте текстом` : `варианта ${option} нет: их ${options.length}`,
        );
      }
      reply = hint !== "" ? `${chosen}${hint}` : text === "" ? chosen : `${chosen} — ${text}`;
    }
    needText(reply, "нужен вариант (option) или текст ответа (text)");
    return { reply, option };
  }

  return {
    // Создание и правка задач, черновики — board-create.ts.
    create(projectId: number, data: CreateTask, opts?: { planId?: number }): Task {
      return createOp(core, projectId, data, opts);
    },

    update(projectId: number, id: string, data: UpdateTask): Task {
      return updateOp(core, projectId, id, data);
    },

    // Снимает черновик без проверки заполненности (как cmd_ready). Возвращает снятые ID.
    ready(projectId: number, ids: string[] | "all"): string[] {
      return readyOp(core, projectId, ids);
    },

    // Черновики плана → new (как ready); задачи из skip остаются черновиками, причина уходит в left.
    publishPlanDrafts(
      projectId: number,
      planId: number,
      skip: Map<string, string> = new Map(),
    ): { published: string[]; left: { id: string; text: string }[] } {
      return publishPlanDraftsOp(core, projectId, planId, skip);
    },

    // Удаляет только черновики плана; событий по удалённым нет.
    removePlanDrafts(projectId: number, planId: number): string[] {
      return removePlanDraftsOp(core, projectId, planId);
    },

    take(projectId: number, id: string, agent: string, opts: { force?: boolean } = {}): Task {
      return op((log) => {
        needText(agent, "использование: sheber take ID АГЕНТ");
        const task = needTask(projectId, id);
        return takeIn(projectId, task, agent, opts.force === true, log);
      });
    },

    next(projectId: number, agent: string, area?: string): Task | null {
      return op((log) => {
        needText(agent, "использование: sheber next АГЕНТ [AREA]");
        needProject(projectId);
        const all = listTasks(db, projectId);
        const eligible = all.filter((t) => t.status !== "new" || !prPinned(t, agent));
        const t = pickNext(eligible, area ? { area } : {});
        return t ? takeIn(projectId, t, agent, false, log) : null;
      });
    },

    // work → new без пометки hold (служебная).
    release(projectId: number, id: string, reason?: string): Task {
      return op((log) => {
        const task = needTask(projectId, id);
        if (task.status !== "work") throw new BoardError("conflict", `${id} не в work/`);
        const t = move(projectId, id, ["work"], { status: "new", owner: "" }, `${id} не в work/`);
        log.event(projectId, id, "sheber", `возвращена в new: ${reason && reason.trim() !== "" ? reason : "без причины"}`, "release");
        log.changed(t);
        return t;
      });
    },

    note(projectId: number, id: string, who: string, text: string, kind: "note" | "usage" = "note"): TaskEvent {
      return op((log) => {
        needText(text, 'использование: sheber note ID АГЕНТ "текст"');
        needTask(projectId, id);
        const t = updateTask(db, projectId, id, { updated: now() });
        const event = log.event(projectId, id, who, text, kind);
        log.changed(t);
        return event;
      });
    },

    // Запись журнала со ссылкой на запуск (выбор модели и т. п.).
    noteRun(projectId: number, id: string, who: string, text: string, runId: number): TaskEvent {
      return op((log) => {
        needText(text, 'использование: sheber note ID АГЕНТ "текст"');
        needTask(projectId, id);
        const t = updateTask(db, projectId, id, { updated: now() });
        const event = log.event(projectId, id, who, text, "note", runId);
        log.changed(t);
        return event;
      });
    },

    // source: agent — модель сама, owner — владелец с сайта, auto — техническая пауза сервиса.
    // Текст паузы агента в виде sheber ask (encodeAsk) — вопрос с вариантами: строка в task_questions.
    hold(projectId: number, id: string, reason: string, source: "agent" | "owner" | "auto" = "agent", resetPr = false): Task {
      const ask = source === "agent" ? parseAsk(reason) : null;
      return op((log) => {
        if (resetPr) {
          db.prepare("UPDATE tasks SET pr_number = NULL, pr_url = NULL, pr_ready = 0 WHERE project_id = ? AND id = ?").run(projectId, id);
          db.prepare("UPDATE task_pr_state SET pushed_sha = '' WHERE project_id = ? AND task_id = ?").run(projectId, id);
        }
        return ask ? askIn(projectId, id, ask, log) : holdIn(projectId, id, reason, source, null, log);
      });
    },

    // Вопрос агента владельцу: одна строка и до QUESTION_OPTIONS_MAX вариантов; пауза — как hold агента.
    // details — JSON вида вопроса (например, разрешение команды): отмена автопилота возвращает вопрос с ним же.
    ask(projectId: number, id: string, input: AskInput & { details?: string }): Task {
      return op((log) => askIn(projectId, id, input, log, input.details ?? ""));
    },

    // Движок отказал исполнителю в командах: пауза с вопросом «Разрешить `<префикс>` в проекте?» (permission-request.ts).
    // Пауза — как вопрос агента: в «Ждёт меня» она вопросом с кнопками; что разрешать — в details.
    askPermission(projectId: number, id: string, prefixes: string[]): Task {
      const q = permissionQuestion(prefixes);
      return op((log) => askIn(projectId, id, { question: q.question, options: q.options }, log, q.details));
    },

    // Пауза снята без ответа: живая сессия продолжает работу сама.
    resume(projectId: number, id: string): Task {
      const live = waitingLive(projectId, id);
      if (!live) return op((log) => resumeIn(projectId, id, log));
      const t = op((log) => liveResumeIn(projectId, id, live.agent, log));
      live.deliverAnswer("");
      return t;
    },

    // Ответ владельца на паузу: заметка «владелец: …» в журнал, затем снятие с паузы (как resume).
    answer(projectId: number, id: string, input: AnswerTask): Task {
      // ответ в живую сессию (процесс агента ждёт): отправка — после COMMIT, когда задача уже в work
      let live: { handle: LiveHandle; reply: string } | null = null;
      const t = op((log) => {
        const { reply, option } = resolveAnswer(projectId, id, input);
        ownerAnswers.add(log.event(projectId, id, "owner", `владелец: ${reply}`, "note"));
        // вопрос о разрешении команды: вариант меняет команды проекта (в той же транзакции, что ответ)
        const permission = option !== undefined ? parsePermissionDetails(getQuestionDetails(projectId, id)) : null;
        const effect = permission ? applyPermissionAnswer(db, projectId, permission, option!) : null;
        if (effect) log.event(projectId, id, "sheber", effect, "note");
        const handle = waitingLive(projectId, id);
        if (!handle) return resumeIn(projectId, id, log);
        live = { handle, reply };
        return liveResumeIn(projectId, id, handle.agent, log);
      });
      const sent = live as { handle: LiveHandle; reply: string } | null;
      sent?.handle.deliverAnswer(sent.reply);
      return t;
    },

    // Ответ судьи за владельца: тот же выбор варианта/текста и снятие с паузы, но заметка от by.who
    // «решил <label> за владельца: … — <причина>»; в ownerAnswers событие не попадает, права команд судья не меняет.
    answerByJudge(projectId: number, id: string, input: AnswerTask, by: { who: string; label: string; reason: string }): Task {
      // живая сессия ждёт ответа так же, как при ответе владельца: отправка — после COMMIT
      let live: { handle: LiveHandle; reply: string } | null = null;
      const t = op((log) => {
        if (parsePermissionDetails(getQuestionDetails(projectId, id)) !== null) {
          throw new BoardError("forbidden", `${id}: вопрос о разрешении команды решает только владелец`);
        }
        const { reply } = resolveAnswer(projectId, id, input);
        log.event(projectId, id, by.who, `решил ${by.label} за владельца: ${reply} — ${by.reason}`, "note");
        const handle = waitingLive(projectId, id);
        if (!handle) return resumeIn(projectId, id, log);
        live = { handle, reply };
        return liveResumeIn(projectId, id, handle.agent, log);
      });
      const sent = live as { handle: LiveHandle; reply: string } | null;
      sent?.handle.deliverAnswer(sent.reply);
      return t;
    },

    // Ответ судьи на вопрос о разрешении команды (board-auto.ts): allow — команда в project.commands,
    // deny — подсказка в журнале; затем снятие с паузы. Событие не попадает в ownerAnswers.
    answerPermissionByJudge(projectId: number, id: string, input: PermissionJudgeAnswer, by: JudgeBy): Task {
      return answerPermissionByJudgeOp(core, projectId, id, input, by);
    },

    // Закрыть задачу с паузы по правилу (board-auto.ts): hold → done одной транзакцией, merged "-" — без слияния.
    closeByRule(projectId: number, id: string, input: CloseByRule): Task {
      return closeByRuleOp(core, projectId, id, input);
    },

    // Закрыть без выполнения (дубль, не нужна): draft/new/hold → old. Ветку и рабочую копию убирает вызывающий.
    archive(projectId: number, id: string, reason: string, who: string): Task {
      return op((log) => {
        needText(reason, "нужна причина: почему задача закрывается без выполнения");
        const task = needTask(projectId, id);
        const blocked: Partial<Record<TaskStatus, string>> = {
          work: `${id} в работе — закрыть без выполнения нельзя: сначала верни её в new или поставь на паузу`,
          review: `${id} на проверке — закрыть без выполнения нельзя: сначала верни её с проверки или поставь на паузу`,
          done: `${id} уже выполнена и закрыта — закрыть без выполнения нельзя`,
          old: `${id} уже в архиве`,
        };
        const why = blocked[task.status];
        if (why) throw new BoardError("conflict", why);
        const t = move(
          projectId,
          id,
          ["draft", "new", "hold"],
          { status: "old", owner: "", hold_reason: "" },
          `${id} успели передвинуть — закрыть без выполнения можно только черновик, новую или задачу на паузе`,
        );
        dropQuestion(projectId, id);
        log.event(projectId, id, who, `закрыта без выполнения: ${reason.trim()}`, "archived");
        log.changed(t);
        return t;
      });
    },

    // Долгие проверки (isClean, check) идут до транзакции, переход — после (board-done.ts).
    done(projectId: number, id: string, opts: DoneOptions): Promise<DoneResult> {
      return doneOp(core, projectId, id, opts);
    },

    // Проверка и линзы — board-review.ts.
    reviewTake(projectId: number, agent: string, opts: { id?: string; area?: string } = {}): Task | null {
      return reviewTakeOp(core, projectId, agent, opts);
    },

    approve(projectId: number, id: string, agent: string, text?: string): Task {
      return approveOp(core, projectId, id, agent, text);
    },

    reject(projectId: number, id: string, agent: string, text: string, max = 2): Task {
      return rejectOp(core, projectId, id, agent, text, max);
    },

    lensesDone(projectId: number, id: string, outcome: LensesOutcome, max = 2): Task {
      return lensesDoneOp(core, projectId, id, outcome, max);
    },

    // Галочка «Проверка другим агентом» — board-verify.ts.
    verifyTake(projectId: number, id: string, reviewer: string, label: string): Task {
      return verifyTakeOp(core, projectId, id, reviewer, label);
    },

    verifySkip(projectId: number, id: string, why: string): Task {
      return verifySkipOp(core, projectId, id, why);
    },

    // Владелец вернул закрытую, но не влитую задачу с замечаниями. С OWNER_RETURN_MAX-го возврата — пауза.
    returnByOwner(projectId: number, id: string, input: ReturnTask): Task {
      return op((log) => {
        const task = needTask(projectId, id);
        if (input.text.trim() === "" && input.comments.length === 0) {
          throw new BoardError("bad_request", "нужно общее замечание или хотя бы одно замечание к строке");
        }
        if (task.status === "done" && isMerged(task)) throw new BoardError("conflict", `${id}: влитую задачу вернуть нельзя`);
        if (task.status !== "done") throw new BoardError("conflict", `${id}: вернуть можно только закрытую задачу`);
        const n = countEvents(db, projectId, id, "owner_return") + 1;
        const detail = getTaskDetail(db, projectId, id)!;
        const body = `${detail.body.replace(/\s+$/, "")}\n\n${ownerReturnSection(n, input)}`;
        const patch: TaskPatch = { status: "new", owner: "", reviewer: "", returns: task.returns + 1, body };
        // задача на доверии — без предела возвратов
        if (n >= OWNER_RETURN_MAX && !isTrusted(task)) {
          patch.status = "hold";
          patch.hold_reason = OWNER_RETURN_HOLD;
        }
        const t = move(projectId, id, ["done"], patch, `${id}: вернуть можно только закрытую задачу`);
        log.event(projectId, id, "owner", formatReturnMessage(input), "owner_return");
        if (t.status === "hold") log.event(projectId, id, "sheber", `HOLD: ${OWNER_RETURN_HOLD}`, "hold_auto");
        log.changed(t);
        return t;
      });
    },

    // ── задачи для человека (SPR-46) — board-human.ts: без ветки, проверки, линз и слияния; who — подпись `user:<id>`

    /** «Взять»: new → work, владелец задачи — человек; назначение переходит на него. */
    takeHuman(projectId: number, id: string, userId: number): Task {
      return takeHumanOp(core, projectId, id, userId);
    },

    /** «Готово» с комментарием: work → done, merged = «-» — слияния у задачи для человека нет. */
    doneHuman(projectId: number, id: string, userId: number, comment: string): Task {
      return doneHumanOp(core, projectId, id, userId, comment);
    },

    /** «Вернуть»: work → new; назначение остаётся. */
    releaseHuman(projectId: number, id: string, who: string, reason?: string): Task {
      return releaseHumanOp(core, projectId, id, who, reason);
    },

    /** Назначить человеку (userId) или снять назначение (null). */
    assignHuman(projectId: number, id: string, userId: number | null, who: string, name?: string): Task {
      return assignHumanOp(core, projectId, id, userId, who, name);
    },

    // ── слияние, возвраты и освобождение задач — board-merge.ts

    markMerged(projectId: number, id: string, sha: string, branch: string, cleaned = true): Task {
      return markMergedOp(core, projectId, id, sha, branch, cleaned);
    },

    // Главная задача роя закрывается сама: все подзадачи закрыты и влиты (архивные не считаются).
    closeParent(projectId: number, id: string, text: string): Task {
      return closeParentOp(core, projectId, id, text);
    },

    // Закрытая задача не влилась — вернуть исполнителю.
    bounce(projectId: number, id: string, reason: string, mainBranch: string): Task {
      return bounceOp(core, projectId, id, reason, mainBranch);
    },

    /** Возврат GitHub с устойчивой дедупликацией в одной транзакции со сменой статуса. */
    returnFromPr(projectId: number, id: string, text: string, keys: string[]): Task {
      return returnFromPrOp(core, projectId, id, text, keys);
    },

    // Закрыта без проверки, а исполнители работают с проверкой: done без reviewer → review.
    sendToReview(projectId: number, id: string): Task {
      return sendToReviewOp(core, projectId, id);
    },

    // Кто «мёртв», решает вызывающий: deadReason возвращает причину или null.
    reap(projectId: number, deadReason: (agent: string, task: Task) => string | null): string[] {
      return reapOp(core, projectId, deadReason);
    },
  };
}

export type Board = ReturnType<typeof createBoard>;
