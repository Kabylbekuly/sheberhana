import type { DatabaseSync } from "node:sqlite";
import { AUTOPILOT_WHO } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { claimAction, finishAction } from "../db/autopilot.ts";
import { answerQuestionRow } from "../db/kb.ts";
import { withTx } from "../db/tx.ts";

// Вопросы техлида к плану (kb_questions.plan_id) не должны висеть в «Ждёт меня», когда план уже не нужен:
// отклонён или все его задачи влиты/old. Такие вопросы закрываются ответом «принято по умолчанию»
// от автопилота и записью answer_kb_question в журнал (видно в «Решено без вас»).

export const PLAN_QUESTION_DEFAULT_ANSWER = "принято по умолчанию";

/** Условие «план закрыт»; p — алиас таблицы plans. Общее для закрытия и для страховки в «Ждёт меня». */
export const CLOSED_PLAN_SQL = `(
  p.status = 'discarded'
  OR (
    EXISTS (SELECT 1 FROM tasks t WHERE t.project_id = p.project_id AND t.plan_id = p.id)
    AND NOT EXISTS (
      SELECT 1 FROM tasks t
      WHERE t.project_id = p.project_id AND t.plan_id = p.id
        AND t.status <> 'old' AND COALESCE(t.merged, '') = ''
    )
  )
)`;

/** Закрыть открытые вопросы закрытых планов (всех или одного проекта/плана). Возвращает число закрытых. */
export function closePlanQuestions(db: DatabaseSync, filter: { projectId?: number; planId?: number } = {}): number {
  const rows = db
    .prepare(
      `SELECT q.id, q.project_id, q.plan_id FROM kb_questions q
       JOIN plans p ON p.id = q.plan_id AND p.project_id = q.project_id
       WHERE q.status = 'open' AND ${CLOSED_PLAN_SQL}
         AND (?1 IS NULL OR q.project_id = ?1) AND (?2 IS NULL OR q.plan_id = ?2)
       ORDER BY q.id`,
    )
    .all(filter.projectId ?? null, filter.planId ?? null) as { id: number; project_id: number; plan_id: number }[];
  let closed = 0;
  for (const r of rows) {
    const done = withTx(db, () => {
      // ключ по вопросу: повторный проход не пишет второе действие
      const claimed = claimAction(db, {
        project_id: r.project_id,
        item_kind: "kb_question",
        action: "answer_kb_question",
        plan_id: r.plan_id,
        question_id: r.id,
        item_key: `plan-closed-question:${r.id}`,
        text: `вопрос №${r.id}: ${PLAN_QUESTION_DEFAULT_ANSWER} — план №${r.plan_id} закрыт`,
      });
      if (!claimed) return false;
      answerQuestionRow(db, r.id, { answer: PLAN_QUESTION_DEFAULT_ANSWER, answered_by: AUTOPILOT_WHO, answered: nowSecond() });
      finishAction(db, claimed.id, "ok", claimed.text);
      return true;
    });
    if (done) closed += 1;
  }
  return closed;
}
