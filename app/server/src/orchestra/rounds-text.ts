import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { OrchestraNextSchema } from "@sheberhana/shared";
import type { OrchestraMessage, OrchestraNext, OrchestraRole } from "@sheberhana/shared";
import { listOrchestraBuilds, listOrchestraMessages } from "../db/orchestra.ts";
import { getUsage } from "../db/runs.ts";

// Тексты чата оркестра: системные фразы, расход, части обсуждения и итоги сборки и идеи.

export const ENTER_TEXT = "Заходят:";
export const WAIT_OWNER_TEXT = "Ждём ответа владельца";
export const RESTART_TEXT = "сервис перезапущен, чат продолжается";
export const SUMMARY_READY_TEXT = "Итог обсуждения готов";
/** «Продолжить» после итога: с этого сообщения начинается новая часть обсуждения (потолки и фаза — заново). */
export const CONTINUE_TEXT = "Продолжение обсуждения";
export const PHASE_DONE = { need: "Часть «что нужно» закончена:", build: "Часть «как сделать» закончена:" } as const;
/** Столько ходов подряд без ответа у одной роли — чат на паузу, а не трата раундов впустую. */
export const MAX_ROLE_FAILURES = 2;
export const ROLE_FAILED_TEXT = "Пауза:";
/** Пометка в тексте паузы по лимиту движка: «после» — время, когда оркестр продолжится сам. */
export const LIMIT_RETRY_MARK = "Лимит движка: продолжу сам после ";
/** Системное сообщение о повторе после сброса лимита; по числу таких сообщений считаются автоповторы подряд. */
export const AUTO_RETRY_TEXT = "Автоповтор после сброса лимита движка";
/** Столько раз подряд оркестр продолжается сам; потом — как раньше, ждёт владельца. */
export const MAX_AUTO_RETRIES = 3;
/** Время сброса лимита неизвестно (движок его не назвал) — пробуем снова через столько минут. */
export const LIMIT_RETRY_FALLBACK_MIN = 30;
export const IDEA_SECTIONS = ["Суть", "За", "Против", "Идеи", "Открытые вопросы", "Вывод"];

export function nextFileName(round: number): string {
  return `next-${round}.json`;
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function readNext(file: string): Promise<{ next: OrchestraNext } | { error: string }> {
  const name = path.basename(file);
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    return { error: `файл ${name} не создан` };
  }
  if (raw.trim() === "") return { error: `файл ${name} пуст` };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { error: `файл ${name} — не JSON` };
  }
  const parsed = OrchestraNextSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    return { error: `неверный ${name} — ${where}${issue?.message ?? "не по схеме"}` };
  }
  return { next: parsed.data };
}

/** Расход оркестра: usage всех запусков, на которые ссылаются сообщения его сборок (модератор, роли, команда). */
export function orchestraSpent(db: DatabaseSync, orchestraId: number): number {
  const runs = new Set<number>();
  for (const b of listOrchestraBuilds(db, orchestraId)) {
    for (const m of listOrchestraMessages(db, b.id)) if (m.run_id !== null) runs.add(m.run_id);
  }
  let sum = 0;
  for (const id of runs) sum += getUsage(db, id)?.cost_usd ?? 0;
  return sum;
}

/** Расход части чата: usage запусков, на которые ссылаются её сообщения. */
export function partSpent(db: DatabaseSync, messages: OrchestraMessage[]): number {
  const runs = new Set<number>();
  for (const m of messages) if (m.run_id !== null) runs.add(m.run_id);
  let sum = 0;
  for (const id of runs) sum += getUsage(db, id)?.cost_usd ?? 0;
  return sum;
}

const isContinue = (m: OrchestraMessage) => m.kind === "system" && m.text.startsWith(CONTINUE_TEXT);

/**
 * Текущая часть обсуждения сборки: сообщения после последнего «Продолжение обсуждения» (нет его — все).
 * `base` — номер раунда, с которого часть началась: потолок раундов считается от него.
 */
export function chatPart(messages: OrchestraMessage[]): { messages: OrchestraMessage[]; base: number } {
  let idx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isContinue(messages[i]!)) {
      idx = i;
      break;
    }
  }
  if (idx < 0) return { messages, base: 0 };
  const before = messages.slice(0, idx + 1);
  return { messages: messages.slice(idx + 1), base: before.reduce((max, m) => Math.max(max, m.round), 0) };
}

/** Часть чата по сообщениям текущей части обсуждения: после «Заходят: …» — «как сделать». */
export function phaseOfChat(messages: OrchestraMessage[]): "need" | "build" {
  return chatPart(messages).messages.some((m) => m.kind === "system" && m.text.startsWith(ENTER_TEXT)) ? "build" : "need";
}

/** Итог сборки (Markdown): итоги частей, решения, кто что делает, открытые вопросы. */
export function buildSummaryText(goal: string, roles: OrchestraRole[], messages: OrchestraMessage[], reason: string | null): string {
  const title = (k: string) => roles.find((r) => r.key === k)?.title ?? k;
  const who = (m: OrchestraMessage) => (m.author === "owner" ? "владелец" : title(m.author));
  const list = (items: string[]) => (items.length > 0 ? items.join("\n") : "— нет");
  const parts = messages
    .filter((m) => m.kind === "system" && (m.text.startsWith(PHASE_DONE.need) || m.text.startsWith(PHASE_DONE.build)))
    .map((m) => `- ${m.text.replace(/\n/g, "\n  ")}`);
  const decisions = messages.filter((m) => m.kind === "decision").map((m) => `- ${m.text} (${who(m)})`);
  const tasks = messages
    .filter((m) => m.kind === "task")
    .map((m) => `- ${m.to.length > 0 ? m.to.map(title).join(", ") : "все"}: ${m.text} (поручил: ${who(m)})`);
  const answered = new Set(messages.filter((m) => m.author === "owner" && m.reply_to !== null).map((m) => m.reply_to));
  const open = messages
    .filter((m) => m.kind === "question" && !answered.has(m.id) && (m.blocking || m.to.includes("owner")))
    .map((m) => `- ${m.to.includes("owner") ? "владельцу" : m.to.map(title).join(", ")}: ${m.text} (спросил: ${who(m)})`);
  return [
    "# Итог обсуждения",
    "",
    `Цель: ${goal.trim()}`,
    ...(reason ? ["", `Обсуждение остановлено раньше срока: ${reason}. Итог — по тому, что есть.`] : []),
    "",
    "## Итоги частей",
    list(parts),
    "",
    "## Решения",
    list(decisions),
    "",
    "## Кто что делает",
    list(tasks),
    "",
    "## Открытые вопросы",
    list(open),
    "",
  ].join("\n");
}

export function ideaSummaryText(
  goal: string,
  messages: OrchestraMessage[],
  reason: string | null,
  roles: Pick<OrchestraRole, "key" | "title" | "phase">[] = [],
): string {
  const part = chatPart(messages).messages;
  const final = [...part].reverse().find((m) => m.kind === "system" && m.author === "orchestrator" && m.text.startsWith(PHASE_DONE.need));
  const answered = new Set(messages.filter((m) => m.author === "owner").map((m) => m.reply_to));
  const questions = messages.filter((m) => m.kind === "question" && !answered.has(m.id)).map((m) => `- ${m.text}`);
  const decisions = messages.filter((m) => m.kind === "decision").map((m) => `- ${m.text}`);
  // чьих оценок нет: роли первого круга без своего сообщения-оценки в текущей части
  const missing = roles
    .filter((r) => r.phase === "need" && !part.some((m) => m.author === r.key && m.kind === "message"))
    .map((r) => r.title);
  const missingText = missing.length > 0 ? `Нет оценок от: ${missing.join(", ")}.` : "";
  const partial = decisions.length > 0;
  const none = partial ? ["Отдельной оценки нет — см. «Решения чата» ниже.", missingText].filter(Boolean).join(" ") : "Оценка не завершена.";
  const fallback = [
    `## Суть\n${goal}`, `## За\n${none}`, `## Против\n${none}`,
    `## Идеи\n${partial ? "См. «Решения чата» ниже." : "Потом — требуется завершить обсуждение."}`,
    `## Открытые вопросы\n${questions.join("\n") || "Не зафиксированы."}`,
    `## Вывод\n${partial
      ? `Опираться на решения чата.${missingText ? ` ${missingText} Дослушать их, прежде чем решать.` : ""}`
      : "Сначала проверить — завершить оценку спроса, рисков и того, кто платит."}`,
  ].join("\n\n");
  return [final ? final.text.slice(PHASE_DONE.need.length).trim() : fallback,
    ...(reason ? [`Обсуждение остановлено раньше срока: ${reason}.`] : []),
    "## Решения чата", decisions.join("\n") || "Не зафиксированы.",
    ...(questions.length ? ["### Неотвеченные вопросы чата", ...questions] : []),
  ].join("\n\n");
}

/** Когда продолжить после паузы по лимиту: время из пометки в тексте паузы или null (пауза не по лимиту). */
export function limitRetryAt(text: string): Date | null {
  if (!text.startsWith(ROLE_FAILED_TEXT)) return null;
  const at = text.indexOf(LIMIT_RETRY_MARK);
  if (at < 0) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(text.slice(at + LIMIT_RETRY_MARK.length));
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  return new Date(y, mo - 1, d, h, mi, s);
}

/** Сколько автоповторов уже было подряд: с последнего слова владельца или «Продолжить». */
export function autoRetryCount(messages: OrchestraMessage[]): number {
  let n = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.author === "owner" || isContinue(m)) break;
    if (m.kind === "system" && m.text.startsWith(AUTO_RETRY_TEXT)) n += 1;
  }
  return n;
}
