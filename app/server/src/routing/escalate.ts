import { COMPLEXITY_LABEL, COMPLEXITY_ORDER } from "@sheberhana/shared";
import type { Complexity, ModelSource } from "@sheberhana/shared";

// Повышение модели при неудачах: чистая логика по истории задачи, без базы.
// История — записи task_events по порядку id, со сведениями о запуске (runs), если запись к нему привязана.

/** Метка паузы «выше сложной некуда»: по ней история видит, что владелец снял задачу с такой паузы. */
export const EXHAUSTED_MARK = "ПОВЫШАТЬ НЕКУДА";

/** Фраза технической паузы, когда исполнитель вышел, не закрыв задачу (runner/worker.ts). */
const NOT_CLOSED = "завершился, не закрыв задачу";

export interface HistoryRow {
  event_id: number;
  kind: string;
  text: string;
  run_id: number | null;
  run_role: string | null;
  run_complexity: Complexity | null;
  run_source: ModelSource | null;
}

export interface Attempt {
  run_id: number;
  source: ModelSource;
  level: Complexity | null;
  outcome: "failed" | "ok" | "neutral";
  reasons: string[];
}

export type HistoryItem = { type: "attempt"; attempt: Attempt } | { type: "reset" };

export interface Raise {
  from: Complexity;
  to: Complexity;
  failures: number;
  reasons: string[];
}

export interface Escalation {
  level: Complexity;
  raises: Raise[];
  pending: Raise | null;
  exhausted: { failures: number; reasons: string[] } | null;
}

const RULE_SOURCES: ModelSource[] = ["project_rule", "global_rule"];
const OK_KINDS = new Set(["done", "to_review", "approve", "merged"]);

/** Причина неудачи по записи журнала или null, если запись — не неудача. */
function failureReason(row: HistoryRow): string | null {
  if (row.kind === "reject") return "возврат с проверки";
  if (row.kind === "bounced") return "слияние не прошло";
  if (row.kind === "owner_return") return "возврат владельцем";
  if (row.kind === "hold_auto" && row.text.includes(NOT_CLOSED)) return NOT_CLOSED;
  return null;
}

/** Паузы «нужно решение человека» по пределу возвратов (core/board.ts): с проверки и владельцем. */
const LIMIT_HOLDS = ["проверка вернула", "Владелец вернул задачу"];

/** Запись hold_auto — пауза по пределу возвратов: после её снятия серии неудач и возвратов считаются заново. */
export function isLimitHold(text: string): boolean {
  return LIMIT_HOLDS.some((m) => text.includes(m));
}

/**
 * Попытки исполнителя и сбросы серии — из записей журнала. Сброс — пауза «повышать некуда» и снятие с паузы
 * по пределу возвратов: владелец разобрал задачу, поэтому прежние неудачи не должны сразу снова ставить её на паузу.
 */
export function historyItems(rows: HistoryRow[]): HistoryItem[] {
  const items: HistoryItem[] = [];
  let cur: Attempt | null = null;
  let limitHeld = false;
  for (const row of rows) {
    if (row.kind === "hold_auto" && row.text.includes(EXHAUSTED_MARK)) {
      items.push({ type: "reset" });
      cur = null;
      limitHeld = false;
      continue;
    }
    if (row.kind === "hold_auto" || row.kind === "hold" || row.kind === "hold_owner") {
      limitHeld = row.kind === "hold_auto" && isLimitHold(row.text);
    } else if (row.kind === "resume") {
      if (limitHeld) {
        items.push({ type: "reset" });
        cur = null;
      }
      limitHeld = false;
      continue;
    }
    if (row.run_id !== null && row.run_role === "worker" && row.run_source !== null && (cur === null || row.run_id !== (cur as Attempt).run_id)) {
      cur = { run_id: row.run_id, source: row.run_source, level: row.run_complexity, outcome: "neutral", reasons: [] };
      items.push({ type: "attempt", attempt: cur });
    }
    if (!cur) continue;
    const reason = failureReason(row);
    if (reason) {
      cur.outcome = "failed";
      cur.reasons.push(reason);
    } else if (OK_KINDS.has(row.kind) && cur.outcome === "neutral") {
      cur.outcome = "ok";
    }
  }
  return items;
}

/** Уровень правила для следующего запуска: base, поднятый за серии из threshold неудач подряд. */
export function escalate(base: Complexity, items: HistoryItem[], threshold: number): Escalation {
  let level = base;
  let streak = 0;
  let reasons: string[] = [];
  const raises: Raise[] = [];
  let pending: Raise | null = null;
  let exhausted: Escalation["exhausted"] = null;
  for (const item of items) {
    if (item.type === "reset") {
      streak = 0;
      reasons = [];
      exhausted = null;
      continue;
    }
    const a = item.attempt;
    if (!RULE_SOURCES.includes(a.source) || a.level !== level) continue;
    pending = null;
    if (a.outcome === "ok") {
      streak = 0;
      reasons = [];
    } else if (a.outcome === "failed") {
      streak += 1;
      reasons.push(...a.reasons);
      if (streak >= threshold) {
        const i = COMPLEXITY_ORDER.indexOf(level);
        if (i >= COMPLEXITY_ORDER.length - 1) {
          exhausted = { failures: streak, reasons: [...reasons] };
        } else {
          const r: Raise = { from: level, to: COMPLEXITY_ORDER[i + 1], failures: streak, reasons: [...reasons] };
          raises.push(r);
          pending = r;
          level = r.to;
          streak = 0;
          reasons = [];
        }
      }
    }
  }
  return { level, raises, pending, exhausted };
}

function times(n: number): string {
  const d10 = n % 10;
  const d100 = n % 100;
  return d10 >= 2 && d10 <= 4 && (d100 < 12 || d100 > 14) ? `${n} раза` : `${n} раз`;
}

function attempts(n: number): string {
  const d10 = n % 10;
  const d100 = n % 100;
  if (d10 === 1 && d100 !== 11) return `${n} попытка`;
  if (d10 >= 2 && d10 <= 4 && (d100 < 12 || d100 > 14)) return `${n} попытки`;
  return `${n} попыток`;
}

/** Запись в журнал о повышении уровня. */
export function raiseNote(r: Raise, model?: string): string {
  const to = COMPLEXITY_LABEL[r.to] + (model ? ` (${model})` : "");
  return (
    `модель повышена: ${COMPLEXITY_LABEL[r.from]} → ${to}, потому что ${times(r.failures)} подряд ` +
    `не справилась на уровне «${COMPLEXITY_LABEL[r.from]}»: ${r.reasons.join(", ")}`
  );
}

/** Причина паузы, когда выше сложной повышать некуда. Без фразы технической паузы — иначе её посчитают неудачей. */
export function exhaustedReason(e: { failures: number; reasons: string[] }, model?: string): string {
  const who = `модель уровня «${COMPLEXITY_LABEL.hard}»` + (model ? ` (${model})` : "");
  const why = e.reasons.map((r) => (r === NOT_CLOSED ? "не закрыл задачу" : r)).join(", ");
  return (
    `${EXHAUSTED_MARK}: ${times(e.failures)} подряд не справилась ${who}: ${why}. ` +
    `Разрежьте задачу, допишите контекст или укажите модель в задаче явно; ` +
    `после снятия с паузы — ещё ${attempts(e.failures)} на сложной`
  );
}
