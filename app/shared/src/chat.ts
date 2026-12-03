// Чат проекта (SPR-58, этап 1 docs/REBUILD-PLAN.md): разговор владельца с основной моделью проекта.
// Не путать со старым «Чатом команды» (room.ts) — его схемы сюда не импортируются.
import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";

/** Максимальная длина названия чата. */
export const CHAT_TITLE_MAX = 120;
/** Максимальная длина сообщения владельца. */
export const CHAT_TEXT_MAX = 20_000;
/** Максимальная длина ответа модели (и любого сообщения в ленте). */
export const CHAT_REPLY_MAX = 100_000;
/** Название чата, если владелец его не задал. */
export const CHAT_DEFAULT_TITLE = "Новый чат";
/** Наибольшая страница сообщений за один запрос. */
export const CHAT_PAGE_MAX = 200;

/** Текст отказа записи в перенесённый чат (SPR-65, этап 5): чат идеи только для чтения. */
export const CHAT_READ_ONLY_MESSAGE = "чат перенесён из «Идей» — только для чтения";

const Id = z.number().int().positive();

/**
 * Вид сообщения. `card` (SPR-59) — карточка: текст — JSON карточки (`parseChatCard` в chat-link.ts).
 * `critique` (SPR-60) — ответ роли чата на «Критику ролей»; база принимает его без миграции (у kind нет CHECK).
 */
export const ChatMessageKindSchema = z.enum(["message", "system", "card", "critique"]);
export type ChatMessageKind = z.infer<typeof ChatMessageKindSchema>;

/**
 * Автор сообщения: владелец, система, агент `agent:<id>` (id — положительное целое)
 * или роль чата `role:<ключ>` (SPR-60; ключ по ROLE_KEY_RE из role.ts).
 */
export const ChatAuthorSchema = z.string().regex(/^(owner|system|agent:[1-9]\d*|role:[a-z][a-z0-9-]*)$/);
export type ChatAuthor = z.infer<typeof ChatAuthorSchema>;

const TitleSchema = z.string().trim().min(1).max(CHAT_TITLE_MAX);

export const ChatSchema = z.object({
  id: Id,
  project_id: Id,
  title: z.string().max(CHAT_TITLE_MAX),
  /** Агент чата; null — основная модель проекта. */
  agent_id: Id.nullable(),
  archived: z.boolean(),
  /** Откуда чат (SPR-65): `idea:<id оркестра>` у перенесённой идеи; у прочих поля нет. */
  source: z.string().max(100).optional(),
  /** Только для чтения (перенесённая идея); у обычных чатов поля нет. */
  read_only: z.boolean().optional(),
  created: DateTimeSecSchema,
  updated: DateTimeSecSchema,
});
export type Chat = z.infer<typeof ChatSchema>;

/** Чат в списке: кто отвечает и сколько потрачено. */
export const ChatStageSchema = z.enum(["discussion", "tasks", "work", "done"]);
export type ChatStage = z.infer<typeof ChatStageSchema>;

export const ChatViewSchema = ChatSchema.extend({
  agent_name: z.string().nullable(),
  engine: z.string().nullable(),
  model: z.string().nullable(),
  spent_usd: z.number().nonnegative(),
  /** Этап: discussion — задач нет; tasks — есть, ни одна не взята; work — идёт работа; done — все влиты. */
  stage: ChatStageSchema.optional(),
  /** Влитые и все связанные задачи (архивные не в счёт; задачи плана — через план). */
  merged: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative().optional(),
  /** Расход чата плюс расход связанных задач. */
  spent_total_usd: z.number().nonnegative().optional(),
});
export type ChatView = z.infer<typeof ChatViewSchema>;

export const ChatMessageSchema = z.object({
  id: Id,
  chat_id: Id,
  author: ChatAuthorSchema,
  /** Роль ответившего; null — основная модель. */
  role_key: z.string().nullable(),
  model: z.string().nullable(),
  kind: ChatMessageKindSchema,
  text: z.string().max(CHAT_REPLY_MAX),
  run_id: Id.nullable(),
  created: DateTimeSecSchema,
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

/** Страница ленты; next_before — id для следующего запроса старых сообщений, null — дальше нет. */
export const ChatMessagePageSchema = z.object({
  items: z.array(ChatMessageSchema).max(CHAT_PAGE_MAX),
  next_before: Id.nullable(),
});
export type ChatMessagePage = z.infer<typeof ChatMessagePageSchema>;

// ── запросы

export const CreateChatSchema = z.object({
  title: TitleSchema.optional(),
  agent_id: Id.optional(),
});
export type CreateChat = z.infer<typeof CreateChatSchema>;

export const UpdateChatSchema = z
  .object({
    title: TitleSchema.optional(),
    archived: z.boolean().optional(),
    agent_id: Id.nullable().optional(),
  })
  .refine((v) => v.title !== undefined || v.archived !== undefined || v.agent_id !== undefined, {
    message: "нужно хотя бы одно поле: title, archived или agent_id",
  });
export type UpdateChat = z.infer<typeof UpdateChatSchema>;

export const PostChatMessageSchema = z.object({
  text: z.string().trim().min(1).max(CHAT_TEXT_MAX),
});
export type PostChatMessage = z.infer<typeof PostChatMessageSchema>;

/** Основная модель проекта: agent_id — задано владельцем, main_agent_id — кто ответит на самом деле. */
export const ChatSettingsSchema = z.object({
  agent_id: Id.nullable(),
  main_agent_id: Id.nullable(),
});
export type ChatSettings = z.infer<typeof ChatSettingsSchema>;

export const UpdateChatSettingsSchema = z.object({
  agent_id: Id.nullable(),
});
export type UpdateChatSettings = z.infer<typeof UpdateChatSettingsSchema>;

/** Ход модели в чате: идёт ли ответ и сколько сообщений владельца ждут следующего хода. */
export const ChatTurnStateSchema = z.object({
  chat_id: Id,
  state: z.enum(["idle", "running"]),
  run_id: Id.nullable(),
  queued: z.number().int().nonnegative(),
});
export type ChatTurnState = z.infer<typeof ChatTurnStateSchema>;
