import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isFreeScope } from "@sheberhana/shared";
import type { Decision, Plan, ServerEvent, TaskEvent } from "@sheberhana/shared";
import { isOwnerAnswer } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { insertDecision, listDecisions } from "../db/decisions.ts";
import { getTask, listEvents } from "../db/tasks.ts";
import { withTx } from "../db/tx.ts";

// Предложения решений сами, без модели: ответ владельца на вопрос агента и явные выборы утверждённого плана
// становятся решениями в статусе proposed. Владелец принимает или отклоняет их сам.

/** Начало записи журнала, которую пишет board.answer. */
const ANSWER_PREFIX = "владелец: ";
const HOLD_PREFIX = "HOLD: ";
/** Хвост вопроса с вариантами (askReason в core/board.ts). */
const OPTIONS_MARK = " — варианты: ";
const TITLE_MAX = 120;

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function shorten(s: string, max = TITLE_MAX): string {
  const t = oneLine(s);
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Пустой или однословный ответ («да», «ок», «давай») — не решение. */
export function isTrivialAnswer(text: string): boolean {
  const words = oneLine(text)
    .split(" ")
    .filter((w) => /[\p{L}\p{N}]/u.test(w));
  return words.length <= 1;
}

const scopeOf = (scope: string[]) => (isFreeScope(scope) ? [] : scope.map((p) => p.trim()).filter((p) => p !== ""));

/**
 * Заметка ответа владельца — только та, что записал сам board.answer (серверный признак isOwnerAnswer).
 * Поле who и текст «владелец: …» задаёт и клиент (POST note, MCP), поэтому они не доказательство и не проверяются.
 */
function isAnswer(ev: TaskEvent): boolean {
  return isOwnerAnswer(ev) && ev.text.startsWith(ANSWER_PREFIX);
}

/**
 * Ответ владельца на вопрос агента → proposed: контекст — вопрос (последняя пауза агента до ответа),
 * решение — ответ, scope — scope задачи. Не вопрос агента, пустой или однословный ответ, повтор — null.
 *
 * Заметка должна быть записана board.answer (объект события с шины; заметка через note с who="owner" не подходит),
 * а resume — из той же операции: resume той же задачи, в журнале сразу за заметкой.
 */
export function proposeFromAnswer(db: DatabaseSync, projectId: number, ev: TaskEvent, resume: TaskEvent, time = nowSecond()): Decision | null {
  if (!isAnswer(ev)) return null;
  if (resume.kind !== "resume" || resume.task_id !== ev.task_id || resume.id <= ev.id) return null;
  const answer = ev.text.slice(ANSWER_PREFIX.length).trim();
  if (isTrivialAnswer(answer)) return null;
  const ref = `${ev.task_id}#${ev.id}`;
  if (listDecisions(db, projectId, { source_kind: "question", source_ref: ref }).length > 0) return null;
  const events = listEvents(db, projectId, ev.task_id);
  const next = events.filter((e) => e.id > ev.id).sort((a, b) => a.id - b.id)[0];
  if (!next || next.id !== resume.id) return null;
  // последняя пауза до ответа; отвечают только на паузу агента — паузы владельца и сервиса не вопросы
  const before = events.filter((e) => e.id < ev.id && e.text.startsWith(HOLD_PREFIX)).sort((a, b) => a.id - b.id);
  const hold = before[before.length - 1];
  if (!hold || hold.kind !== "hold") return null;
  const context = hold.text.slice(HOLD_PREFIX.length).trim();
  const question = context.includes(OPTIONS_MARK) ? context.slice(0, context.indexOf(OPTIONS_MARK)) : context;
  const task = getTask(db, projectId, ev.task_id);
  return insertDecision(db, {
    project_id: projectId,
    title: shorten(question) || shorten(answer),
    context: `Вопрос ${hold.who} по задаче ${ev.task_id}: ${context}`,
    decision: answer,
    scope: task ? scopeOf(task.scope) : [],
    source_kind: "question",
    source_ref: ref,
    author: "owner",
    time,
  });
}

/**
 * Строка явного выбора в тексте плана: «Решение: …», «Выбор: …» или «Решено: …» (можно пунктом списка и жирным).
 * Хвост берётся целиком и чистится oneLine — без пересекающихся `\s*` перед концом строки, перебор линейный.
 */
const CHOICE_RE = /^[ \t]*(?:[-*][ \t]+)?\**(?:Решение|Выбор|Решено)\**[ \t]*[:—–]\**(.*)$/i;
/** Строки длиннее — не выбор (текст пишет модель; длинную строку не разбираем вовсе). */
const CHOICE_LINE_MAX = 2000;
const TASK_ID_RE = /\bSPR-\d+-[A-Z][A-Z0-9_]*(?:-[A-Z0-9_]+)*\b/g;

/** Явные выборы из текста плана: строки «Решение: …». Нет — пустой список. */
export function planChoices(text: string): string[] {
  const out: string[] = [];
  for (const l of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (l.length > CHOICE_LINE_MAX) continue;
    const m = CHOICE_RE.exec(l);
    const choice = m ? oneLine(m[1]!) : "";
    if (choice !== "" && !out.includes(choice)) out.push(choice);
  }
  return out;
}

/**
 * Ключ выбора плана: `plan:N#<хеш текста выбора>`. От содержимого, а не от позиции: правка плана (выбор убрали
 * или вставили выше) не сдвигает ключи уже записанных выборов.
 */
export function planChoiceRef(planId: number, choice: string): string {
  return `plan:${planId}#${createHash("sha1").update(oneLine(choice)).digest("hex").slice(0, 12)}`;
}

/**
 * Утверждённый план → proposed по каждому явному выбору из его текста. scope — у задач проекта, названных в строке
 * выбора; не названо или названные задачи не найдены — на весь проект (ненайденные ID названы в контексте, владелец
 * видит это до принятия). Все выборы плана пишутся одной транзакцией; повтор проверяется по каждому выбору
 * (source_ref — planChoiceRef), так что повторное утверждение или переименование дублей не создаёт, а недописанные — дописывает.
 */
export function proposeFromPlan(db: DatabaseSync, plan: Plan, time = nowSecond()): Decision[] {
  if (plan.status !== "approved") return [];
  const choices = planChoices(plan.summary);
  if (choices.length === 0) return [];
  const goal = shorten(plan.title?.trim() || plan.goal, 200);
  return withTx(db, () => {
    const have = new Set(listDecisions(db, plan.project_id, { source_kind: "plan" }).map((d) => d.source_ref));
    const out: Decision[] = [];
    choices.forEach((choice) => {
      const ref = planChoiceRef(plan.id, choice);
      if (have.has(ref)) return;
      let scope: string[] = [];
      const missing: string[] = [];
      // названа задача со свободным scope (весь проект) — решение тоже на весь проект, иначе оно выпадет из её задания
      let whole = false;
      for (const id of new Set(choice.match(TASK_ID_RE) ?? [])) {
        const t = getTask(db, plan.project_id, id);
        if (!t) missing.push(id);
        else if (isFreeScope(t.scope)) whole = true;
        for (const p of t ? scopeOf(t.scope) : []) if (!scope.includes(p)) scope.push(p);
      }
      if (whole) scope = [];
      const note = missing.length > 0 && scope.length === 0 ? ` Задачи ${missing.join(", ")} не найдены — область не сужена, решение на весь проект.` : "";
      out.push(
        insertDecision(db, {
          project_id: plan.project_id,
          title: shorten(choice),
          context: `План №${plan.id} «${goal}», утверждён владельцем.${note}`,
          decision: choice,
          scope,
          source_kind: "plan",
          source_ref: ref,
          author: "lead",
          time,
        }),
      );
    });
    return out;
  });
}

/** Подписка на шину: предложения из ответов владельца и утверждённых планов. Возвращает отписку. */
export function subscribeDecisionProposals(deps: { db: DatabaseSync; bus: EventBus; log?: (msg: string) => void }): () => void {
  const { db, bus } = deps;
  // заметка «владелец: …», ждущая resume следующей же рассылкой; любое другое событие её сбрасывает.
  // board.answer отдаёт заметку и resume подряд (op → flush); у note() за заметкой идёт task.changed, у позднего resume — своя операция
  let pending: { projectId: number; event: TaskEvent } | null = null;
  return bus.on((e: ServerEvent) => {
    const answer = pending;
    pending = null;
    try {
      if (e.type === "task.event") {
        if (isAnswer(e.event)) pending = { projectId: e.project_id, event: e.event };
        else if (answer && answer.projectId === e.project_id) proposeFromAnswer(db, e.project_id, answer.event, e.event);
      } else if (e.type === "plan.changed") proposeFromPlan(db, e.plan);
    } catch (err) {
      // база закрыта или запись не легла — предложение пропускаем, работа сервиса идёт дальше
      deps.log?.(`решения: предложение не записано — ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}
