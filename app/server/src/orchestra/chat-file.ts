import fs from "node:fs/promises";
import path from "node:path";
import type { OrchestraMessage, OrchestraMessageKind, OrchestraRole } from "@sheberhana/shared";

// Выгрузка чата сборки в chat.md: роль читает файл целиком и отвечает одним сообщением.

export const CHAT_FILE = "chat.md";

export interface ChatParticipant {
  role: OrchestraRole;
  /** Модель роли (из её агента); нет — в подписи только название. */
  model?: string | undefined;
}

export interface ChatFileInput {
  goal: string;
  participants: ChatParticipant[];
  messages: OrchestraMessage[];
}

const KIND_LABEL: Record<OrchestraMessageKind, string> = {
  message: "сообщение",
  decision: "РЕШЕНИЕ",
  task: "ПОРУЧЕНИЕ",
  question: "ВОПРОС",
  system: "система",
};

/** Подпись автора: «Название · модель», «Оркестр», «Владелец». */
export function authorLabel(author: string, participants: ChatParticipant[]): string {
  if (author === "orchestrator") return "Оркестр";
  if (author === "owner") return "Владелец";
  const p = participants.find((x) => x.role.key === author);
  if (!p) return author;
  return p.model ? `${p.role.title} · ${p.model}` : p.role.title;
}

function quote(text: string): string {
  return text
    .trim()
    .split("\n")
    .map((l) => (l === "" ? ">" : `> ${l}`))
    .join("\n");
}

function messageBlock(m: OrchestraMessage, participants: ChatParticipant[]): string {
  const kind = KIND_LABEL[m.kind];
  const marker = m.kind === "decision" || m.kind === "task" || m.kind === "question" ? "▶ " : "";
  const head = [`### ${marker}№${m.id} · раунд ${m.round} · ${authorLabel(m.author, participants)}`];
  const meta = [`вид: ${kind}`, `кому: ${m.to.length > 0 ? m.to.map((k) => `@${k}`).join(" ") : "всем"}`];
  if (m.kind === "question") meta.push(m.blocking ? "блокирует: да" : "блокирует: нет");
  if (m.reply_to !== null) meta.push(`в ответ на №${m.reply_to}`);
  return [...head, meta.join(" · "), "", quote(m.text)].join("\n");
}

/** Текст chat.md: сверху цель и участники, затем сообщения по порядку. */
export function renderChat(input: ChatFileInput): string {
  const { goal, participants, messages } = input;
  const lines = ["# Чат оркестра", "", "## Цель", "", goal.trim(), "", "## Участники", ""];
  if (participants.length === 0) lines.push("— ролей нет");
  for (const p of participants) {
    lines.push(`- @${p.role.key} — ${p.role.title}${p.model ? ` · ${p.model}` : ""} (права: ${p.role.rights})`);
  }
  lines.push("- Оркестр — ведёт раунды", "- Владелец — человек, главное слово за ним", "", "## Сообщения", "");
  if (messages.length === 0) lines.push("Сообщений пока нет.");
  else lines.push(messages.map((m) => messageBlock(m, participants)).join("\n\n"));
  return `${lines.join("\n")}\n`;
}

/** Пишет chat.md в папку и возвращает путь к файлу. */
export async function writeChatFile(dir: string, input: ChatFileInput): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, CHAT_FILE);
  await fs.writeFile(file, renderChat(input));
  return file;
}
