import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";
import { TaskIdSchema } from "./task.ts";

// «Дела владельца» (SPR-72): отдельный список дел, которые автопилот пауз оставляет владельцу
// (не задачи доски). Пункт закрывается отметкой done_at/done_by, отмена автопилота удаляет пункт.

export const OwnerTodoSchema = z.object({
  id: z.number().int().positive(),
  project_id: z.number().int().positive(),
  /** Задача доски, к которой относится дело; null — без задачи. */
  task_id: TaskIdSchema.nullable(),
  text: z.string().min(1),
  created: DateTimeSecSchema,
  done_at: DateTimeSecSchema.nullable(),
  done_by: z.string().nullable(),
});
export type OwnerTodo = z.infer<typeof OwnerTodoSchema>;

export const OwnerTodoListSchema = z.array(OwnerTodoSchema);
export type OwnerTodoList = z.infer<typeof OwnerTodoListSchema>;
