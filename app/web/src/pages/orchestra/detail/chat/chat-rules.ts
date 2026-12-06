import type { OrchestraDetail, OrchestraMessage, OrchestraRole } from "@sheberhana/shared";
import { t } from "@/i18n";

/** Автор-не-роль: подписи. */
const AUTHOR_TITLE: Record<string, string> = {
  get orchestrator() { return t("Оркестр"); },
  get owner() { return t("Владелец"); },
};

/** Название автора или адресата: роль по ключу, «Оркестр», «Владелец»; неизвестный ключ — сам ключ. */
export function authorTitle(key: string, roles: readonly OrchestraRole[]): string {
  return roles.find((r) => r.key === key)?.title ?? (Object.hasOwn(AUTHOR_TITLE, key) ? AUTHOR_TITLE[key]! : key);
}

/** Буквы аватара: первые буквы двух первых слов названия (по пробелу и дефису). */
export function initials(title: string): string {
  const words = title.split(/[\s\-–—_]+/u).filter(Boolean);
  const letters = words.slice(0, 2).map((w) => Array.from(w)[0] ?? "");
  return letters.join("").toUpperCase() || "?";
}

/** Цвета аватара — палитра темы; выбор устойчив по ключу роли. */
const AVATAR_COLORS = [
  "bg-status-new",
  "bg-status-review",
  "bg-status-work",
  "bg-status-done",
  "bg-status-hold",
  "bg-status-draft",
] as const;

export function avatarColor(key: string): string {
  if (key === "owner") return "bg-foreground";
  if (key === "orchestrator") return "bg-muted-foreground";
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length]!;
}

/** Открытые блокирующие вопросы владельцу: вопрос, `blocking`, `to` с `owner`, ответа владельца нет. */
export function openOwnerQuestions(messages: readonly OrchestraMessage[]): OrchestraMessage[] {
  const answered = new Set(messages.filter((m) => m.author === "owner" && m.reply_to !== null).map((m) => m.reply_to));
  return messages.filter((m) => m.kind === "question" && m.blocking && m.to.includes("owner") && !answered.has(m.id));
}

/** Почему поля владельца нет; `null` — поле есть. */
export function inputBlockedReason(detail: OrchestraDetail, readOnly: boolean): string | null {
  if (readOnly) return t("Старая сборка — писать можно только в последнюю.");
  if (detail.orchestra.status === "stopped") return t("Оркестр остановлен — писать в чат нельзя.");
  if (detail.orchestra.status === "done") return t("Оркестр завершён — писать в чат нельзя.");
  return null;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Адресаты из текста: `@ключ` или `@название` роли (без учёта регистра), в порядке появления.
 * Неизвестные `@слова` пропускаются — сервис ответил бы на них 400.
 */
export function mentionedRoles(text: string, roles: readonly OrchestraRole[]): string[] {
  const hits: { key: string; at: number }[] = [];
  for (const r of roles) {
    let at = -1;
    for (const name of [r.key, r.title]) {
      // после имени — не буква, не цифра и не дефис, чтобы `@back` не совпало с `@backend`
      const re = new RegExp(`(^|[^\\p{L}\\p{N}_])@${escapeRe(name)}(?![\\p{L}\\p{N}_-])`, "iu");
      const m = re.exec(text);
      if (m && (at < 0 || m.index < at)) at = m.index;
    }
    if (at >= 0) hits.push({ key: r.key, at });
  }
  return hits.sort((a, b) => a.at - b.at).map((h) => h.key);
}

/** Набираемое упоминание у курсора: `@` в начале слова и буквы после него до курсора. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|\s)@([\p{L}\p{N}_-]*)$/u.exec(before);
  if (!m) return null;
  return { start: before.length - m[2]!.length - 1, query: m[2]! };
}

/** Роли для подсказки: ключ или название начинается с запроса (или содержит его). */
export function suggestRoles(query: string, roles: readonly OrchestraRole[]): OrchestraRole[] {
  const q = query.toLowerCase();
  if (!q) return [...roles];
  const starts = roles.filter((r) => r.key.toLowerCase().startsWith(q) || r.title.toLowerCase().startsWith(q));
  const rest = roles.filter(
    (r) => !starts.includes(r) && (r.key.toLowerCase().includes(q) || r.title.toLowerCase().includes(q)),
  );
  return [...starts, ...rest];
}

/** Короткая выдержка текста одной строкой. */
export function snippet(text: string, max = 80): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}
