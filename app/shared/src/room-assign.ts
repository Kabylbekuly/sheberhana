import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";
import { MAX_TOPIC_TITLE, MemberRoleSchema, ROOM_TEXT_MAX, RoomTopicSchema, TopicTaskSchema } from "./room.ts";
import { RoomTaskAreaSchema, RoomTaskScopeSchema } from "./room-case.ts";

// Раскладка работы по эскалации и дежурства (docs/TEAM-CHAT.md, этап 4 «Команда»): пункты раскладки, тела и ответы
// маршрутов server/src/api/rooms-assign.ts (…/room/topics/:num/split, …/room/duty) и действие техлида propose_split.

/** Сколько пунктов в одной раскладке. */
export const SPLIT_MAX = 20;

export const SplitKindSchema = z.enum(["ai", "human"]);
export type SplitKind = z.infer<typeof SplitKindSchema>;

/** Кому: человек (user_id или имя) или агент (agent_id); role — «кто-нибудь в этой роли» (сначала дежурный). */
export const SplitAssigneeSchema = z.object({
  role: MemberRoleSchema.optional(),
  user_id: z.number().int().positive().optional(),
  name: z.string().trim().min(1).max(100).optional(),
  agent_id: z.number().int().positive().optional(),
});
export type SplitAssignee = z.infer<typeof SplitAssigneeSchema>;

export const SplitItemSchema = z.object({
  title: z.string().trim().min(1).max(MAX_TOPIC_TITLE),
  body: z.string().trim().max(ROOM_TEXT_MAX).default(""),
  kind: SplitKindSchema,
  scope: RoomTaskScopeSchema.default([]),
  area: RoomTaskAreaSchema.optional(),
  assignee: SplitAssigneeSchema.default({}),
});
export type SplitItem = z.infer<typeof SplitItemSchema>;
export type SplitItemInput = z.input<typeof SplitItemSchema>;

export const SplitItemsSchema = z.array(SplitItemSchema).min(1).max(SPLIT_MAX);

export const SplitStatusSchema = z.enum(["open", "applied", "replaced"]);
export type SplitStatus = z.infer<typeof SplitStatusSchema>;

/** Действие техлида propose_split: пункты и разбор причин. */
export const ProposeSplitSchema = z.object({
  items: SplitItemsSchema,
  analysis: z.string().trim().max(ROOM_TEXT_MAX).default(""),
});
export type ProposeSplit = z.infer<typeof ProposeSplitSchema>;

/** POST …/room/topics/:num/split — «Распределить». */
export const ApplySplitBodySchema = z.object({
  items: SplitItemsSchema,
  /** ИИ-задачи сразу new; по умолчанию — черновики. */
  publish: z.boolean().default(false),
  split_id: z.number().int().positive().optional(),
});
export type ApplySplitBody = z.infer<typeof ApplySplitBodySchema>;
export type ApplySplitBodyInput = z.input<typeof ApplySplitBodySchema>;

/** GET …/room/topics/:num/split — последнее предложение раскладки и можно ли мне распределять. */
export const SplitViewSchema = z.object({
  split: z
    .object({
      id: z.number().int(),
      author: z.string(),
      analysis: z.string(),
      items: z.array(SplitItemSchema),
      status: SplitStatusSchema,
      created: z.string(),
    })
    .nullable(),
  can_apply: z.boolean(),
});
export type SplitView = z.infer<typeof SplitViewSchema>;

/** Задача, созданная «Распределить». */
export const SplitTaskSchema = TopicTaskSchema.extend({ kind: z.string(), assignee_user_id: z.number().nullable() });
export type SplitTask = z.infer<typeof SplitTaskSchema>;

/** Ответ «Распределить»: тема (fixing) и созданные задачи. */
export const SplitResultSchema = z.object({ topic: RoomTopicSchema, tasks: z.array(SplitTaskSchema) });
export type SplitResult = z.infer<typeof SplitResultSchema>;

/** POST …/room/duty — смена дежурства. */
export const DutyShiftBodySchema = z.object({
  role: MemberRoleSchema,
  member_id: z.number().int().positive(),
  from: DateTimeSecSchema,
  to: DateTimeSecSchema.nullable().optional(),
  weekly: z.boolean().default(false),
});
export type DutyShiftBody = z.infer<typeof DutyShiftBodySchema>;
export type DutyShiftBodyInput = z.input<typeof DutyShiftBodySchema>;
