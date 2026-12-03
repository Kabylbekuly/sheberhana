// Чат и доска (SPR-59, этап 2 docs/REBUILD-PLAN.md): какие задачи и планы родились в каком чате и из каких сообщений,
// карточки в ленте чата (сообщение kind = "card", текст — JSON карточки) и живое состояние карточек одним запросом.
import { z } from "zod";
import { McpRequestStatusSchema } from "./mcp.ts";
import { PlanStatusSchema } from "./plan.ts";
import { DateTimeSecSchema } from "./run.ts";
import { ComplexitySchema, TaskIdSchema, TaskStatusSchema } from "./task.ts";

const Id = z.number().int().positive();

/** Наибольшее число сообщений в выделении. */
export const CHAT_SELECTION_MAX = 50;
/** Наибольшая длина выделенного отрывка. */
export const CHAT_EXCERPT_MAX = 5000;

/** Что родилось из чата: задача или план. */
export const ChatLinkKindSchema = z.enum(["task", "plan"]);
export type ChatLinkKind = z.infer<typeof ChatLinkKindSchema>;

/**
 * Состояние связи: drafting — модель пишет черновик, linked — задача/план создан и привязан,
 * queued — задача в очереди исполнителей, planning — идёт планирование, failed — не вышло (см. error).
 */
export const ChatLinkStatusSchema = z.enum(["drafting", "linked", "queued", "planning", "failed"]);
export type ChatLinkStatus = z.infer<typeof ChatLinkStatusSchema>;

export const ChatLinkSchema = z.object({
  id: Id,
  chat_id: Id,
  project_id: Id,
  kind: ChatLinkKindSchema,
  status: ChatLinkStatusSchema,
  /** Сообщения чата, из которых родилась связь. */
  message_ids: z.array(Id),
  excerpt: z.string().max(CHAT_EXCERPT_MAX),
  /** Сообщение владельца с просьбой; null — нет или удалено. */
  request_message_id: Id.nullable(),
  task_id: TaskIdSchema.nullable(),
  plan_id: Id.nullable(),
  /** Карточка связи в ленте; null — ещё нет. */
  card_message_id: Id.nullable(),
  error: z.string(),
  created: DateTimeSecSchema,
  updated: DateTimeSecSchema,
});
export type ChatLink = z.infer<typeof ChatLinkSchema>;

// ── карточки в ленте

export const ChatCardSchema = z.discriminatedUnion("type", [
  /** Задача из чата (связь chat_links). */
  z.object({ type: z.literal("task"), link_id: Id }),
  /** План из чата (связь chat_links). */
  z.object({ type: z.literal("plan"), link_id: Id }),
  /** Подтверждение действия модели чата (ключ MCP чата и его запросы). */
  z.object({ type: z.literal("confirm"), key_id: Id }),
  /** Вопрос исполнителя по задаче чата: event_id — событие паузы в журнале задачи. */
  z.object({ type: z.literal("question"), task_id: TaskIdSchema, event_id: Id }),
]);
export type ChatCard = z.infer<typeof ChatCardSchema>;

/** Карточка из текста сообщения kind = "card"; битый или чужой текст — null (не бросает). */
export function parseChatCard(text: unknown): ChatCard | null {
  if (typeof text !== "string") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const res = ChatCardSchema.safeParse(raw);
  return res.success ? res.data : null;
}

/** Строка о карточке для треда модели (вместо JSON). */
export function chatCardSummary(card: ChatCard): string {
  switch (card.type) {
    case "task":
      return `[карточка: задача из чата, связь ${card.link_id}]`;
    case "plan":
      return `[карточка: план из чата, связь ${card.link_id}]`;
    case "confirm":
      return `[карточка: подтверждение действий, ключ ${card.key_id}]`;
    case "question":
      return `[карточка: вопрос исполнителя по задаче ${card.task_id}]`;
  }
}

// ── выделение сообщений → задача или план

export const ChatSelectionSchema = z.object({
  message_ids: z.array(Id).min(1).max(CHAT_SELECTION_MAX),
  excerpt: z.string().max(CHAT_EXCERPT_MAX).optional(),
  mode: z.enum(["task", "plan"]),
});
export type ChatSelection = z.infer<typeof ChatSelectionSchema>;

// ── живое состояние карточек и «Задачи чата»

export const ChatLinkQuestionSchema = z.object({
  question: z.string(),
  options: z.array(z.string()),
});
export type ChatLinkQuestion = z.infer<typeof ChatLinkQuestionSchema>;

export const ChatLinkTaskSchema = z.object({
  id: TaskIdSchema,
  title: z.string(),
  status: TaskStatusSchema,
  area: z.string(),
  complexity: ComplexitySchema.nullable(),
  /** Коммит слияния; нет — не влита. */
  merged: z.string().optional(),
  /** Открытый вопрос исполнителя (sheber ask); нет — вопроса нет. */
  question: ChatLinkQuestionSchema.optional(),
});
export type ChatLinkTask = z.infer<typeof ChatLinkTaskSchema>;

export const ChatLinkPlanSchema = z.object({
  id: Id,
  status: PlanStatusSchema,
  /** Название плана; без названия — начало цели. */
  title: z.string(),
  /** Задачи, созданные планом. */
  tasks: z.array(ChatLinkTaskSchema),
});
export type ChatLinkPlan = z.infer<typeof ChatLinkPlanSchema>;

/** Связь с живым состоянием: задача (kind task) или план (kind plan); null — ещё нет или удалены. */
export const ChatLinkViewSchema = ChatLinkSchema.extend({
  task: ChatLinkTaskSchema.nullable(),
  plan: ChatLinkPlanSchema.nullable(),
});
export type ChatLinkView = z.infer<typeof ChatLinkViewSchema>;

export const ChatConfirmRequestSchema = z.object({
  id: Id,
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
  status: McpRequestStatusSchema,
  result: z.string(),
});
export type ChatConfirmRequest = z.infer<typeof ChatConfirmRequestSchema>;

export const ChatConfirmSchema = z.object({
  key_id: Id,
  requests: z.array(ChatConfirmRequestSchema),
});
export type ChatConfirm = z.infer<typeof ChatConfirmSchema>;

/** Ответ GET /api/projects/:pid/chats/:id/links. */
export const ChatLinksViewSchema = z.object({
  links: z.array(ChatLinkViewSchema),
  confirms: z.array(ChatConfirmSchema),
});
export type ChatLinksView = z.infer<typeof ChatLinksViewSchema>;
