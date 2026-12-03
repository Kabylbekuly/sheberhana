import { ESCALATE_AFTER, isTopicStatusOf } from "@sheberhana/shared";
import type { TopicKind, TopicStatus } from "@sheberhana/shared";

// Переходы статусов тем (docs/TEAM-CHAT.md). Одна таблица: вид → из статуса → куда можно.
// Повторное открытие закрытого обращения — не переход, а новая тема с reopened_from.

export const TOPIC_MOVES: { readonly [K in TopicKind]: Readonly<Partial<Record<TopicStatus, readonly TopicStatus[]>>> } = {
  case: {
    signal: ["triage"],
    // closed из разбора — дубликат или не баг
    triage: ["waiting", "fixing", "closed"],
    waiting: ["triage", "closed"],
    fixing: ["retest", "escalated"],
    // retest → fixing по ✗; при attempts ≥ ESCALATE_AFTER — только escalated
    retest: ["closed", "fixing", "escalated"],
    escalated: ["fixing"],
    closed: [],
  },
  discussion: {
    open: ["ideas", "dropped"],
    ideas: ["converge", "dropped"],
    converge: ["conclusion", "dropped"],
    // «Доработать» → ideas
    conclusion: ["accepted", "ideas", "dropped"],
    accepted: [],
    dropped: [],
  },
  question: {
    open: ["answered"],
    answered: ["accepted"],
    accepted: [],
  },
  decision: {
    open: ["accepted", "dropped"],
    accepted: [],
    dropped: [],
  },
};

/** Статусы, в которые тема вида kind может перейти из from; attempts — неудачные перепроверки обращения. */
export function nextStatuses(kind: TopicKind, from: string, attempts = 0): TopicStatus[] {
  if (!isTopicStatusOf(kind, from)) return [];
  const all = [...(TOPIC_MOVES[kind][from] ?? [])];
  if (kind !== "case" || from !== "retest") return all;
  // После ✗ попытка станет attempts + 1: достигла порога — эскалация, иначе снова исправление.
  const failed = attempts + 1;
  return all.filter((s) => (s === "fixing" ? failed < ESCALATE_AFTER : s === "escalated" ? failed >= ESCALATE_AFTER : true));
}

/** Можно ли перевести тему вида kind из from в to. */
export function canMove(kind: TopicKind, from: string, to: string, attempts = 0): boolean {
  return (nextStatuses(kind, from, attempts) as string[]).includes(to);
}

/** Закрывающие статусы: тема получает closed-время. */
export function isFinalStatus(kind: TopicKind, status: string): boolean {
  return isTopicStatusOf(kind, status) && (TOPIC_MOVES[kind][status] ?? []).length === 0;
}
