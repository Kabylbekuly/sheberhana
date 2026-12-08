import type { Task, TaskEvent } from "@sheberhana/shared";

// Галочка задачи «Проверка другим агентом» (verify_agent): после done задачу один раз проверяет агент-проверяющий
// на другом движке или модели. Ровно один круг, без пауз и без предела возвратов. Путь проверки — runner/worker-verify.ts.

/**
 * Нужна ли задаче проверка другим агентом. Поле verify_agent добавляет соседняя ветка (миграция и схема задачи),
 * поэтому читаем его через каст: после слияния обеих веток каст уберём.
 */
export function needsVerifier(task: Task): boolean {
  return (task as { verify_agent?: boolean }).verify_agent === true;
}

/** Начало записи журнала (вид to_review), когда задачу берёт проверяющий-другой-агент. */
export const VERIFY_TAKE = "ПРОВЕРКА ДРУГИМ АГЕНТОМ";
/** Начало заметки, когда задача идёт на слияние без проверки (проверяющий упал или его нет). */
export const UNVERIFIED = "НЕ ПРОВЕРЕНА";
/** Раздел тела задачи с замечаниями проверяющего: его видит исполнитель при возврате и владелец в задаче. */
export const VERIFY_NOTES_HEADING = "## Замечания проверяющего";

/**
 * Круг проверки уже пройден: после записи VERIFY_TAKE проверяющий одобрил, вернул, или задача ушла
 * дальше «не проверенной». Взятая, но прерванная проверка (остановка, перезапуск) кругом не считается.
 */
export function verifyRoundDone(events: Pick<TaskEvent, "kind" | "text">[]): boolean {
  let started = false;
  for (const e of events) {
    if (e.kind === "to_review" && e.text.startsWith(VERIFY_TAKE)) started = true;
    else if (started && (e.kind === "approve" || e.kind === "reject")) return true;
    else if (started && e.kind === "note" && e.text.startsWith(UNVERIFIED)) return true;
  }
  return false;
}

/** Тело задачи с замечаниями проверяющего в конце (раздел VERIFY_NOTES_HEADING). */
export function withVerifyNotes(body: string, who: string, text: string): string {
  return `${body.replace(/\s+$/, "")}\n\n${VERIFY_NOTES_HEADING} (${who})\n\n${text.trim()}\n`;
}
