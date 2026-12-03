import { z } from "zod";

/** Сторона диффа: `new` — строка новой версии (добавленная или контекст), `old` — удалённая строка (номер в старой версии). */
export const ReturnSideSchema = z.enum(["new", "old"]);
export type ReturnSide = z.infer<typeof ReturnSideSchema>;

export const RETURN_COMMENT_MAX = 4000;
export const RETURN_TEXT_MAX = 8000;
export const RETURN_COMMENTS_MAX = 200;

/** Замечание владельца к строке изменений. */
export const ReturnCommentSchema = z.object({
  path: z.string().min(1),
  line: z.number().int().min(1),
  side: ReturnSideSchema,
  text: z
    .string()
    .max(RETURN_COMMENT_MAX)
    .refine((s) => s.trim().length > 0, { message: "Текст замечания пуст" }),
});
export type ReturnComment = z.infer<typeof ReturnCommentSchema>;

/** Возврат закрытой, но не влитой задачи: общее замечание и/или замечания к строкам. */
export const ReturnTaskSchema = z
  .object({
    text: z.string().max(RETURN_TEXT_MAX).default(""),
    comments: z.array(ReturnCommentSchema).max(RETURN_COMMENTS_MAX).default([]),
  })
  .refine((r) => r.text.trim().length > 0 || r.comments.length > 0, {
    message: "Нужно общее замечание или хотя бы одно замечание к строке",
    path: ["text"],
  });
export type ReturnTask = z.output<typeof ReturnTaskSchema>;
export type ReturnTaskInput = z.input<typeof ReturnTaskSchema>;

export const OWNER_RETURN_PREFIX = "ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ";

/** Многострочный текст: последующие строки с отступом в два пробела, чтобы строка не начиналась с `#` или `-`. */
function indentLines(text: string): string {
  return text.trim().replace(/\r\n?/g, "\n").split("\n").join("\n  ");
}

/**
 * Текст сообщения возврата — общий для сервиса (журнал, файл задачи) и сайта (предпросмотр).
 * Первая строка — `ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: <общий текст или «замечания к строкам»>`,
 * затем по строке на замечание, по порядку «путь, строка».
 */
export function formatReturnMessage(input: ReturnTask): string {
  const general = input.text.trim();
  const head = `${OWNER_RETURN_PREFIX}: ${general === "" ? "замечания к строкам" : indentLines(general)}`;
  const comments = [...input.comments].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line,
  );
  const lines = comments.map(
    (c) => `- ${c.path}:${c.line}${c.side === "old" ? " (удалённая строка)" : ""} — ${indentLines(c.text)}`,
  );
  return [head, ...lines].join("\n");
}
