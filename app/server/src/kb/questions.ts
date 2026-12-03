import type { DatabaseSync } from "node:sqlite";
import type { KbQuestion } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { answerQuestionRow, getPage, getQuestion, insertQuestion } from "../db/kb.ts";
import { getPlan } from "../db/plans.ts";
import { withTx } from "../db/tx.ts";
import type { KbAuthor } from "./pages.ts";

// Открытые вопросы базы знаний: задать, ответить, разобрать список вопросов из текста агента.

export type AskKbQuestion = { text: string; page_id?: number | null; plan_id?: number | null };

function checkRefs(db: DatabaseSync, projectId: number, pageId: number | null, planId: number | null): void {
  if (pageId !== null) {
    const page = getPage(db, pageId);
    if (!page || page.project_id !== projectId) throw new BoardError("bad_request", `Страница ${pageId} не найдена`);
  }
  if (planId !== null) {
    const plan = getPlan(db, planId);
    if (!plan || plan.project_id !== projectId) throw new BoardError("bad_request", `План ${planId} не найден`);
  }
}

export function askQuestion(db: DatabaseSync, projectId: number, q: AskKbQuestion, askedBy: string): KbQuestion {
  const text = q.text.trim();
  if (text === "") throw new BoardError("bad_request", "Пустой вопрос");
  const pageId = q.page_id ?? null;
  const planId = q.plan_id ?? null;
  checkRefs(db, projectId, pageId, planId);
  return insertQuestion(db, {
    project_id: projectId,
    page_id: pageId,
    plan_id: planId,
    text,
    asked_by: askedBy,
    created: nowSecond(),
  });
}

/** Отвечает на вопрос; уже отвеченный можно переответить — ответ заменяется. */
export function answerQuestion(
  db: DatabaseSync,
  projectId: number,
  id: number,
  answer: string,
  author: KbAuthor,
): KbQuestion {
  const q = getQuestion(db, id);
  if (!q || q.project_id !== projectId) throw new BoardError("not_found", `Вопрос ${id} не найден`);
  const text = answer.trim();
  if (text === "") throw new BoardError("bad_request", "Пустой ответ");
  return answerQuestionRow(db, id, { answer: text, answered_by: author.name, answered: nowSecond() });
}

/** Строки текста без маркеров списка; пустые и заголовки `#…` пропущены. */
export function questionLines(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const bare = line.replace(/^(?:[-*+]|\d+[.)])\s+/, "").trim();
    if (bare === "" || /^(?:[-*+]|\d+[.)])$/.test(bare)) continue;
    out.push(bare);
  }
  return out;
}

/** Каждая непустая строка текста — отдельный открытый вопрос плана. Возвращает созданные. */
export function questionsFromText(
  db: DatabaseSync,
  projectId: number,
  planId: number,
  text: string,
  askedBy: string,
): KbQuestion[] {
  return withTx(db, () => questionLines(text).map((t) => askQuestion(db, projectId, { text: t, plan_id: planId }, askedBy)));
}
