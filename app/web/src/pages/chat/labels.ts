import type { Agent, MemberRole, RoomMemberView, RoomMessageView, RoomTopic, TopicKind, TopicStatus } from "@sheberhana/shared";
import { topicStatuses } from "@sheberhana/shared";
import { language, t } from "@/i18n";
import type { CaseActionKind } from "../../api/rooms.ts";

// Подписи и правила страницы «Чат» (docs/TEAM-CHAT.md, раздел «Сайт»).

/** Страница чата проекта: общий чат. */
export const chatPageUrl = (pid: number) => `/p/${pid}/chat`;
/** Тема чата по номеру — так на неё ссылаются задачи. */
export const roomTopicUrl = (pid: number, num: number) => `/p/${pid}/room/${num}`;

export const KIND_LABEL: Record<TopicKind, string> = {
  case: t("Обращение"),
  discussion: t("Обсуждение"),
  question: t("Вопрос"),
  decision: t("Решение"),
};

/** Группы слева — по видам; решения показываются вместе с обсуждениями. */
export const TOPIC_GROUPS: { id: string; title: string; kinds: TopicKind[] }[] = [
  { id: "case", title: t("Обращения"), kinds: ["case"] },
  { id: "discussion", title: t("Обсуждения"), kinds: ["discussion", "decision"] },
  { id: "question", title: t("Вопросы"), kinds: ["question"] },
];

export const STATUS_LABEL: Record<TopicStatus, string> = {
  signal: t("новое"),
  triage: t("разбор"),
  waiting: t("ждёт уточнений"),
  fixing: t("исправляется"),
  retest: t("перепроверка"),
  escalated: t("эскалация"),
  closed: t("закрыто"),
  open: t("открыто"),
  ideas: t("идеи"),
  converge: t("сводим"),
  conclusion: t("вывод"),
  answered: t("есть ответ"),
  accepted: t("принято"),
  dropped: t("снято"),
};

/** Тон значка статуса: ждёт человека, идёт работа, закрыто. */
export function statusTone(status: TopicStatus): "attention" | "active" | "done" {
  if (status === "closed" || status === "accepted" || status === "dropped") return "done";
  if (status === "signal" || status === "retest" || status === "escalated" || status === "conclusion" || status === "answered") return "attention";
  return "active";
}

export const ROLE_LABEL: Record<MemberRole, string> = {
  tester: t("тестировщик"),
  analyst: t("аналитик"),
  lead: t("лид"),
  techlead: t("техлид"),
  dev: t("разработчик"),
  moderator: t("ведущий"),
  owner: t("владелец"),
};

/**
 * Слово для `@роль` в тексте сообщения. Сервис понимает русское название и ключ роли (ROLE_MENTIONS в shared),
 * а перевод («tech lead») — нет, поэтому не по-русски вставляется ключ: `@techlead`.
 */
export function roleMention(role: MemberRole): string {
  return language() === "ru" ? ROLE_LABEL[role] : role;
}

/** Номер агента из ключа автора `agent:<id>`; не агент — `null`. */
export function agentIdOf(author: string): number | null {
  const m = /^agent:(\d+)$/.exec(author);
  return m ? Number(m[1]) : null;
}

export interface AuthorInfo {
  /** Кто: «Владелец», имя агента, «Система», имя человека. */
  name: string;
  /** Подпись под именем: у агента «роль · модель», у человека — роль. */
  sub: string | null;
  agent: boolean;
}

/** Автор сообщения для ленты. Роль — из сообщения, модель — из списка агентов. */
export function authorInfo(
  m: Pick<RoomMessageView, "author" | "author_role" | "author_name">,
  members: readonly RoomMemberView[],
  agents: readonly Agent[],
): AuthorInfo {
  const role = m.author_role && Object.hasOwn(ROLE_LABEL, m.author_role) ? ROLE_LABEL[m.author_role as MemberRole] : m.author_role;
  if (m.author === "system") return { name: t("Система"), sub: null, agent: false };
  if (m.author === "owner") return { name: t("Владелец"), sub: null, agent: false };
  const id = agentIdOf(m.author);
  if (id === null) return { name: m.author_name || m.author, sub: role, agent: false };
  const agent = agents.find((a) => a.id === id);
  const member = members.find((x) => x.agent_id === id);
  const name = agent?.name ?? member?.agent_name ?? t("Агент {id}", { id });
  const sub = [role ?? (member ? ROLE_LABEL[member.role] : null), agent?.model ?? null].filter(Boolean).join(" · ");
  return { name, sub: sub || null, agent: true };
}

/** Имя по ключу участника для «пишет…»: `agent:3` → имя агента. */
export function keyName(key: string, members: readonly RoomMemberView[], agents: readonly Agent[]): string {
  return authorInfo({ author: key, author_role: null }, members, agents).name;
}

/** Порядок статусов внутри группы — как в ходе темы; закрытые в конце. */
export function statusOrder(kind: TopicKind, status: TopicStatus): number {
  const i = topicStatuses(kind).indexOf(status);
  return statusTone(status) === "done" ? 100 + i : i;
}

/** Темы группы, упорядоченные по статусу и свежести. */
export function sortTopics(topics: readonly RoomTopic[]): RoomTopic[] {
  return [...topics].sort(
    (a, b) => statusOrder(a.kind, a.status) - statusOrder(b.kind, b.status) || b.updated.localeCompare(a.updated) || b.num - a.num,
  );
}

/** Какие действия обращения доступны в статусе (сервис проверяет то же самое: rooms/case.ts). */
export function caseActions(topic: Pick<RoomTopic, "kind" | "status">): CaseActionKind[] {
  if (topic.kind !== "case") return [];
  switch (topic.status) {
    case "signal":
      return ["take"];
    case "triage":
      return ["task", "duplicate", "not_a_bug", "need_info"];
    case "fixing":
    case "escalated":
      return ["task"];
    case "retest":
      return ["retest_ok", "retest_fail"];
    case "closed":
      return ["reopen"];
    default:
      return [];
  }
}

export const CASE_ACTION_LABEL: Record<CaseActionKind, string> = {
  take: t("Взять в разбор"),
  duplicate: t("Дубликат…"),
  not_a_bug: t("Не баг…"),
  need_info: t("Нужны уточнения…"),
  task: t("Создать задачу…"),
  retest_ok: t("✓ Работает"),
  retest_fail: t("✗ Не работает…"),
  reopen: t("Открыть заново"),
};

/** Метка предложения агента в первой строке сообщения (server/src/rooms/agent-actions.ts). */
const VERDICT_MARK = "предложение разбора:";

export type VerdictProposal = { verdict: "duplicate"; of: number; reason: string } | { verdict: "not_a_bug"; reason: string };

/**
 * Предложение агента «дубликат / не баг» из текста сообщения-действия; не предложение — `null`.
 * Причина — вторая строка («Предлагаю …»): её и отправит «Согласен».
 */
export function parseVerdict(m: Pick<RoomMessageView, "kind" | "text">): VerdictProposal | null {
  if (m.kind !== "action") return null;
  const [first = "", second = ""] = m.text.split("\n");
  const head = first.trim();
  if (!head.startsWith(VERDICT_MARK)) return null;
  const rest = head.slice(VERDICT_MARK.length).trim();
  const reason = second.trim() || t("по предложению агента");
  const dup = /^duplicate (?:BUG|T)-(\d+)$/.exec(rest);
  if (dup) return { verdict: "duplicate", of: Number(dup[1]), reason };
  return rest === "not_a_bug" ? { verdict: "not_a_bug", reason } : null;
}

/** Текст сообщения без служебной первой строки предложения. */
export function messageText(m: Pick<RoomMessageView, "kind" | "text">): string {
  return parseVerdict(m) ? m.text.split("\n").slice(1).join("\n") : m.text;
}

/** Слово после `@` под курсором: начало `@` и набранное; нет — `null`. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|[^\p{L}\p{N}_@.])@([\p{L}\p{N}_]*)$/u.exec(before);
  if (!m) return null;
  return { start: caret - m[2]!.length - 1, query: m[2]!.toLowerCase().replaceAll("ё", "е") };
}

/** Роли участников для подсказки `@роль`, без повторов; по набранному началу. */
export function suggestRoles(query: string, members: readonly RoomMemberView[]): MemberRole[] {
  const roles: MemberRole[] = [];
  for (const m of members) if (m.role !== "owner" && !roles.includes(m.role)) roles.push(m.role);
  return roles.filter((r) => ROLE_LABEL[r].toLowerCase().startsWith(query) || r.startsWith(query));
}
