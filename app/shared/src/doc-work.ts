import { z } from "zod";
import { TaskIdSchema } from "./task.ts";

/** Области задач, которые считаются документными: их результат — текст, а не код. */
export const DOC_AREAS = ["TEXT", "MARKETING"] as const;
export type DocArea = (typeof DOC_AREAS)[number];

/** Область задачи — документная, без учёта регистра. */
export function isDocArea(area: string): boolean {
  return (DOC_AREAS as readonly string[]).includes(area.toUpperCase());
}

/** Ответ «документ задачи»: путь, текст в markdown, область и готовность. */
export const DocResultSchema = z.object({
  task_id: TaskIdSchema,
  path: z.string().min(1),
  markdown: z.string(),
  area: z.string().refine(isDocArea, { message: "не документная область" }),
  ready: z.boolean(),
});
export type DocResult = z.infer<typeof DocResultSchema>;
