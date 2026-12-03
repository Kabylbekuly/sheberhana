import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";

// Решения проекта (ADR): запись со статусом и областью путей. Номер num — порядковый в проекте, показывается как ADR-N.

export const DecisionStatusSchema = z.enum(["proposed", "accepted", "rejected", "superseded"]);
export type DecisionStatus = z.infer<typeof DecisionStatusSchema>;

export const DECISION_STATUS_LABEL: Record<DecisionStatus, string> = {
  proposed: "предложено",
  accepted: "принято",
  rejected: "отклонено",
  superseded: "заменено",
};

/** Откуда решение: вручную, ответ владельца на вопрос агента, утверждённый план, идея. */
export const DecisionSourceKindSchema = z.enum(["manual", "question", "plan", "idea"]);
export type DecisionSourceKind = z.infer<typeof DecisionSourceKindSchema>;

/** Пути решения — как scope задачи; пустой список — решение на весь проект. */
const ScopeSchema = z.array(z.string().trim().min(1)).max(100);

export const DecisionSchema = z.object({
  id: z.number().int(),
  project_id: z.number().int(),
  num: z.number().int().min(1),
  title: z.string(),
  status: DecisionStatusSchema,
  context: z.string(),
  decision: z.string(),
  alternatives: z.string(),
  consequences: z.string(),
  scope: z.array(z.string()),
  source_kind: DecisionSourceKindSchema,
  /** Ссылка на источник: «ID задачи#id события» у вопроса, «plan:N» у плана; пусто — нет. */
  source_ref: z.string(),
  /** Номер (num) решения, которое заменило это; null — не заменено. */
  superseded_by: z.number().int().nullable(),
  author: z.string(),
  created: DateTimeSecSchema,
  /** Когда принято или отклонено; null — ещё не решено. */
  decided: DateTimeSecSchema.nullable(),
});
export type Decision = z.infer<typeof DecisionSchema>;

/** Подпись решения: «ADR-N». */
export function decisionLabel(d: Pick<Decision, "num">): string {
  return `ADR-${d.num}`;
}

const Text = z.string().max(20000);

export const CreateDecisionSchema = z.object({
  title: z.string().trim().min(1).max(200),
  context: Text.optional(),
  decision: Text.optional(),
  alternatives: Text.optional(),
  consequences: Text.optional(),
  scope: ScopeSchema.optional(),
  // Статус, источник и автора клиент не задаёт: новое решение всегда proposed (принимает владелец отдельным действием),
  // источник — manual, автора ставит сервер. Лишние поля тела отбрасываются.
});
export type CreateDecision = z.infer<typeof CreateDecisionSchema>;

export const UpdateDecisionSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    context: Text.optional(),
    decision: Text.optional(),
    alternatives: Text.optional(),
    consequences: Text.optional(),
    scope: ScopeSchema.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "нечего менять" });
export type UpdateDecision = z.infer<typeof UpdateDecisionSchema>;

/** Замена решения: старое → superseded со ссылкой на новое (by — номер N нового решения ADR-N того же проекта). */
export const SupersedeDecisionSchema = z.object({ by: z.number().int().positive() });
export type SupersedeDecision = z.infer<typeof SupersedeDecisionSchema>;
