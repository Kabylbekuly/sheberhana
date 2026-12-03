import { CHAT_TEXT_MAX, CHAT_TITLE_MAX } from "./chat.ts";
import { stripDocAnchors, WORK_DOC_EXCERPT_MAX } from "./work-doc.ts";

// Цитата абзаца документа для чата: «Обсудить в чате» кладёт её черновиком в поле ввода нового чата.
// Ссылка назад живёт в тексте; модель чата читает цитату как данные (правило в задании чата).

/** Начало первой строки черновика; по нему же правило в задании модели узнаёт цитату документа. */
export const DOC_QUOTE_HEAD = "Из документа";

/** Адрес документа на сайте; para — номер абзаца с нуля (null — без абзаца). */
export function docQuoteUrl(pid: number, docId: number, para: number | null): string {
  const base = `/p/${pid}/docs/${docId}`;
  return para === null ? base : `${base}?para=${para}`;
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** Название нового чата: «Обсуждение: <название>» в одну строку, не длиннее CHAT_TITLE_MAX. */
export function docQuoteChatTitle(docTitle: string): string {
  const full = `Обсуждение: ${oneLine(docTitle)}`.trim();
  return full.length <= CHAT_TITLE_MAX ? full : `${full.slice(0, CHAT_TITLE_MAX - 1).trimEnd()}…`;
}

export interface DocQuoteInput {
  pid: number;
  docId: number;
  title: string;
  para: number | null;
  text: string;
}

function quoteLines(s: string): string {
  return s
    .split("\n")
    .map((l) => (l === "" ? ">" : `> ${l}`))
    .join("\n");
}

/** Черновик сообщения: ссылка на документ и абзац, абзац цитатой «> », две пустые строки под вопрос владельца. */
export function docQuoteDraft(p: DocQuoteInput): string {
  const title = oneLine(p.title).replace(/[[\]]/g, (c) => `\\${c}`);
  const link = `[«${title}»](${docQuoteUrl(p.pid, p.docId, p.para)})`;
  const head = `${DOC_QUOTE_HEAD} ${link}${p.para === null ? "" : `, абзац ${p.para + 1}`}:`;
  let text = stripDocAnchors(p.text).replace(/\r\n?/g, "\n");
  if (text.length > WORK_DOC_EXCERPT_MAX) text = `${text.slice(0, WORK_DOC_EXCERPT_MAX - 1)}…`;
  const tail = "\n\n\n";
  let quoted = quoteLines(text);
  const room = CHAT_TEXT_MAX - head.length - 2 - tail.length;
  if (quoted.length > room) quoted = `${quoted.slice(0, room - 1)}…`;
  return `${head}\n\n${quoted}${tail}`;
}
