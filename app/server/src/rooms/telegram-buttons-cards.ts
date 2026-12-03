import type { DiscussionNext, Proposal, Topic } from "@sheberhana/shared";
import { topicCode } from "@sheberhana/shared";
import { scrubOutgoing } from "./telegram-format.ts";
import type { ScrubOptions } from "./telegram-format.ts";

// Карточки с кнопками для группы Telegram (docs/TEAM-CHAT.md, «Telegram и другие каналы»): тексты, клавиатуры
// и короткие callback_data. В callback_data только код действия и номер записи (тема, сообщение, предложение) —
// без секретов; права и состояние сервер проверяет при нажатии заново (rooms/telegram-buttons.ts).

export interface TgButton {
  text: string;
  callback_data: string;
}
export type Keyboard = TgButton[][];

/**
 * Действия кнопок: rk/rf — перепроверка ✓/✗ (тема), tk — «Беру в разбор» (тема), va/vn — предложение разбора агента
 * «Согласен»/«Нет» (сообщение-предложение), wg — черновик «В работу» (тема и номер задачи обращения по порядку),
 * p+/p- — голос за предложение обсуждения, ca — «Принять» (меню выбора), cn — принять с выбором (t/o/n),
 * cx — назад из меню, cr — «Доработать» (тема).
 */
export const BUTTON_OPS = ["rk", "rf", "tk", "va", "vn", "wg", "p+", "p-", "ca", "cn", "cx", "cr"] as const;
export type ButtonOp = (typeof BUTTON_OPS)[number];

export interface ButtonData {
  op: ButtonOp;
  id: number;
  arg?: string;
}

const DATA_RE = /^([a-z][a-z+-]):(\d{1,12})(?::([a-z0-9]{1,3}))?$/;

export function formatButtonData(d: ButtonData): string {
  return `${d.op}:${d.id}${d.arg !== undefined ? `:${d.arg}` : ""}`;
}

/** Разбор callback_data; чужое, длинное или неизвестное — null. */
export function parseButtonData(raw: string | undefined): ButtonData | null {
  if (!raw || raw.length > 64) return null;
  const m = DATA_RE.exec(raw);
  if (!m || !(BUTTON_OPS as readonly string[]).includes(m[1]!)) return null;
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return { op: m[1] as ButtonOp, id, ...(m[3] !== undefined ? { arg: m[3] } : {}) };
}

const btn = (text: string, d: ButtonData): TgButton => ({ text, callback_data: formatButtonData(d) });

/** Выбор после «Принять»: код в callback_data → next для acceptDiscussion. */
export const ACCEPT_NEXT: Readonly<Record<string, DiscussionNext>> = { t: "tasks", o: "orchestra", n: "none" };
export const ACCEPT_NEXT_TITLES: Readonly<Record<DiscussionNext, string>> = {
  tasks: "задачи через техлида",
  orchestra: "в оркестр",
  none: "только решение",
};

/** Имя ключа участника для людей: owner → «Владелец». */
export const personName = (key: string) => (key === "owner" ? "Владелец" : key);

const EXCERPT_MAX = 1500;
const TITLE_MAX = 200;
const short = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export interface Card {
  text: string;
  keyboard: Keyboard;
}

function head(t: Topic, scrub: ScrubOptions): string {
  return `${topicCode(t)} «${short(scrubOutgoing(t.title, scrub), TITLE_MAX)}»`;
}

export function signalCard(t: Topic, scrub: ScrubOptions): Card {
  return {
    text: `🆕 ${head(t, scrub)} — новый сигнал от ${scrubOutgoing(personName(t.author), scrub)}.\nКто берёт в разбор?`,
    keyboard: [[btn("🔎 Беру в разбор", { op: "tk", id: t.id })]],
  };
}

export function retestCard(t: Topic, scrub: ScrubOptions): Card {
  return {
    text: `🔁 ${head(t, scrub)}: исправление влито. ${scrubOutgoing(personName(t.author), scrub)}, проверьте — работает?`,
    keyboard: [[btn("✓ Работает", { op: "rk", id: t.id }), btn("✗ Не работает", { op: "rf", id: t.id })]],
  };
}

/** Предложение агента закрыть обращение; messageId — сообщение-предложение в чате. */
export function verdictCard(t: Topic, messageId: number, what: string, scrub: ScrubOptions): Card {
  return {
    text: `🤖 Предложение разбора ${head(t, scrub)}: ${scrubOutgoing(what, scrub)}.\nПодтверждает владелец.`,
    keyboard: [[btn("✓ Согласен", { op: "va", id: messageId }), btn("✗ Нет", { op: "vn", id: messageId })]],
  };
}

/** Черновик задачи обращения; index — номер задачи среди задач темы (по порядку создания). */
export function draftCard(t: Topic, task: { id: string; title: string }, index: number, scrub: ScrubOptions): Card {
  return {
    text: `📝 Черновик задачи из ${head(t, scrub)}: ${task.id} «${short(scrubOutgoing(task.title, scrub), TITLE_MAX)}».\nВ работу запускает владелец.`,
    keyboard: [[btn("▶️ В работу", { op: "wg", id: t.id, arg: String(index) })]],
  };
}

export function proposalCard(t: Topic, p: Proposal, scrub: ScrubOptions): Card {
  const body = p.body.trim() === "" ? "" : `\n${short(scrubOutgoing(p.body, scrub), EXCERPT_MAX)}`;
  return {
    text: `💡 ${topicCode(t)} · П-${p.num} «${short(scrubOutgoing(p.title, scrub), TITLE_MAX)}»${body}\n👎 — с причиной ответом на сообщение.`,
    keyboard: proposalKeyboard(p.id),
  };
}

export const proposalKeyboard = (proposalId: number): Keyboard => [[btn("👍", { op: "p+", id: proposalId }), btn("👎", { op: "p-", id: proposalId })]];

/** Строка голосов внизу карточки предложения: заменяется при каждом голосе. */
export const TALLY_PREFIX = "Голоса: ";
export function withTally(text: string, up: number, down: number): string {
  const base = text.replace(new RegExp(`\\n\\n${TALLY_PREFIX}[^\\n]*$`), "");
  return `${base}\n\n${TALLY_PREFIX}👍 ${up} · 👎 ${down}`;
}

export function conclusionCard(t: Topic, scrub: ScrubOptions): Card {
  const excerpt = short(scrubOutgoing((t.conclusion ?? "").trim(), scrub), EXCERPT_MAX);
  return {
    text: `📋 ${head(t, scrub)} — вывод готов.${excerpt ? `\n\n${excerpt}` : ""}\n\nПринять или доработать может автор темы или владелец.`,
    keyboard: conclusionKeyboard(t.id),
  };
}

export const conclusionKeyboard = (topicId: number): Keyboard => [
  [btn("✅ Принять", { op: "ca", id: topicId }), btn("✏️ Доработать", { op: "cr", id: topicId })],
];

export const acceptMenu = (topicId: number): Keyboard => [
  [btn("Задачи через техлида", { op: "cn", id: topicId, arg: "t" })],
  [btn("В оркестр", { op: "cn", id: topicId, arg: "o" }), btn("Только решение", { op: "cn", id: topicId, arg: "n" })],
  [btn("← Назад", { op: "cx", id: topicId })],
];

/** Итог под карточкой: «✓ Проверено — Айгерим, 14:05». */
export function resultMark(what: string, name: string, at: Date, tail = ""): string {
  const hhmm = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  return `${what} — ${name}, ${hhmm}${tail ? `: ${short(tail, 300)}` : ""}`;
}
