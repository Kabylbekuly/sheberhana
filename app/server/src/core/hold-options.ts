import { QUESTION_OPTIONS_MAX } from "@sheberhana/shared";
import { guessQuestion, isStall } from "../overview/attention-sql.ts";

/** Варианты старых и служебных пауз вычисляются без создания вопроса агента в БД. */
export function holdOptions(reason: string): string[] {
  if (isStall(reason)) return [];
  const question = guessQuestion(reason);
  if (question === null) return ["Продолжай", "Реши сам, как лучше"];
  const parts = question.split(/\s+или\s+/i).map((part) => part.trim().replace(/\?+$/, "").trim()).filter(Boolean);
  if (parts.length >= 2) return parts.slice(0, QUESTION_OPTIONS_MAX);
  return ["Да", "Нет", "Реши сам, как лучше"];
}
