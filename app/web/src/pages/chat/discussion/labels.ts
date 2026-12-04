import type { DiscussionNext, ProposalView, RoomMessageView, RoomTopic, TopicStatus } from "@sheberhana/shared";

import { t } from "@/i18n";

// Подписи и разбор обсуждения в карточке темы (docs/TEAM-CHAT.md, «Обсуждение: от темы до вывода»).

/** Сколько раундов агентов в фазе «идеи», потом ведущий сводит (MAX_ROUNDS в server/src/rooms/discussion.ts). */
export const MAX_ROUNDS = 12;

/** Ход обсуждения по шагам: открыто и идеи — один шаг «идеи». */
export const DISCUSSION_STEPS: { id: string; label: string; statuses: TopicStatus[] }[] = [
  { id: "ideas", label: t("идеи"), statuses: ["open", "ideas"] },
  { id: "converge", label: t("сведение"), statuses: ["converge"] },
  { id: "conclusion", label: t("вывод"), statuses: ["conclusion", "accepted"] },
];

/** Обсуждение закрыто: принято или отложено — голосовать и предлагать нельзя. */
export const isDiscussionClosed = (topic: Pick<RoomTopic, "status">) => topic.status === "accepted" || topic.status === "dropped";

/** Шаг хода, на котором тема; закрыта «Отложить» — `null`. */
export function discussionStep(status: TopicStatus): string | null {
  return DISCUSSION_STEPS.find((s) => s.statuses.includes(status))?.id ?? null;
}

// Метки сервиса в системных сообщениях темы (server/src/rooms/discussion.ts).
const ROUND_RE = /^раунд (\d+) · слово: /;
const TO_IDEAS_RE = /^статус: \w+ → ideas/;

/** Сколько раундов прошло в текущей фазе «идеи» (после последнего перехода в ideas) по системным сообщениям ленты. */
export function roundsInPhase(messages: readonly Pick<RoomMessageView, "kind" | "author" | "text">[]): number {
  let n = 0;
  for (const m of messages) {
    if (m.kind !== "system" && m.author !== "system") continue;
    if (TO_IDEAS_RE.test(m.text)) n = 0;
    else if (ROUND_RE.test(m.text)) n++;
  }
  return n;
}

export interface ConclusionParts {
  decided: string;
  rejected: string;
  open: string;
  next: string;
}

/** Блоки вывода по порядку шаблона: заголовок как в тексте ведущего. */
export const CONCLUSION_PARTS: readonly [keyof ConclusionParts, string][] = [
  ["decided", "Решили"],
  ["rejected", "Отбросили"],
  ["open", "Открыто"],
  ["next", "Дальше"],
];

/**
 * Вывод ведущего «**Решили:** … **Отбросили:** …» по блокам (как parseConclusion сервиса);
 * без заголовков — весь текст в «Решили», «—» — пусто.
 */
export function parseConclusion(text: string): ConclusionParts {
  const out: ConclusionParts = { decided: "", rejected: "", open: "", next: "" };
  const heads = CONCLUSION_PARTS.map(([k, title]) => ({ k, at: text.indexOf(`**${title}:**`), len: `**${title}:**`.length })).filter((h) => h.at >= 0);
  if (heads.length === 0) return { ...out, decided: text.trim() };
  heads.sort((a, b) => a.at - b.at);
  heads.forEach((h, i) => {
    const end = i + 1 < heads.length ? heads[i + 1]!.at : text.length;
    const v = text.slice(h.at + h.len, end).trim();
    out[h.k] = v === "—" ? "" : v;
  });
  return out;
}

/** Варианты «Принять»: что сделать после записи решения. */
export const NEXT_OPTIONS: { value: DiscussionNext; label: string; hint: string }[] = [
  { value: "tasks", label: t("Создать задачи"), hint: t("техлид распишет задачи из «Дальше», план ждёт одобрения") },
  { value: "orchestra", label: t("В оркестр"), hint: t("вывод уходит целью новому оркестру") },
  { value: "none", label: t("Ничего"), hint: t("только записать решение в базу знаний") },
];

/** Подпись статуса предложения: «объединено в П-5», «отброшено: причина». */
export function proposalStatusText(p: ProposalView, all: readonly ProposalView[]): string {
  switch (p.status) {
    case "open":
      return t("открыто");
    case "chosen":
      return t("выбрано");
    case "merged": {
      const into = all.find((x) => x.id === p.merged_into);
      return into ? t("объединено в П-{num}", { num: into.num }) : t("объединено");
    }
    case "rejected":
      return p.reason ? t("отброшено: {reason}", { reason: p.reason }) : t("отброшено");
  }
}

/** Голос владельца за предложение (сайт голосует ключом owner); нет — `null`. */
export function ownerVote(p: ProposalView): 1 | -1 | null {
  return p.votes.find((v) => v.voter === "owner")?.value ?? null;
}

/** Ссылки после «Принять»: решение в базе знаний, план быстрой задачи, оркестр. */
export function acceptedLinks(pid: number, topic: Pick<RoomTopic, "decision_num" | "plan_id" | "orchestra_id">): { key: string; label: string; to: string }[] {
  const out: { key: string; label: string; to: string }[] = [];
  if (topic.decision_num !== null) out.push({ key: "decision", label: t("Решение №{num}", { num: topic.decision_num }), to: `/p/${pid}/kb/decisions/${topic.decision_num}` });
  if (topic.plan_id !== null) out.push({ key: "plan", label: t("План №{num}", { num: topic.plan_id }), to: `/p/${pid}/plans/${topic.plan_id}` });
  if (topic.orchestra_id !== null) out.push({ key: "orchestra", label: t("Оркестр №{num}", { num: topic.orchestra_id }), to: `/p/${pid}/orchestras/${topic.orchestra_id}` });
  return out;
}
