import { z } from "zod";
import { MAX_TOPIC_TITLE, ROOM_REASON_MAX, ROOM_TEXT_MAX, RoomTopicSchema, TopicTaskSchema } from "./room.ts";

// Ход обращения кнопками (docs/TEAM-CHAT.md, «Обращения»): тело и ответ POST …/room/topics/:num/case
// (маршрут server/src/api/rooms-case.ts).

const CaseTextSchema = z.string().trim().min(1).max(ROOM_TEXT_MAX);

/** Область задачи из обращения или раскладки: латиница A-Z, до 20 букв. */
export const RoomTaskAreaSchema = z.string().trim().regex(/^[A-Za-z]{1,20}$/, "область — латиница A-Z");

/** Scope задачи из обращения или раскладки: до 50 путей. */
export const RoomTaskScopeSchema = z.array(z.string().trim().min(1).max(500)).max(50);

/** Действие с обращением; of — номер темы-оригинала в чате проекта. */
export const CaseActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("take") }),
  z.object({ action: z.literal("duplicate"), of: z.number().int().positive() }),
  z.object({ action: z.literal("not_a_bug"), reason: z.string().trim().min(1).max(ROOM_REASON_MAX) }),
  z.object({ action: z.literal("need_info"), question: CaseTextSchema }),
  z.object({
    action: z.literal("task"),
    title: z.string().trim().min(1).max(MAX_TOPIC_TITLE),
    body: z.string().trim().max(ROOM_TEXT_MAX).default(""),
    scope: RoomTaskScopeSchema.optional(),
    area: RoomTaskAreaSchema.optional(),
  }),
  z.object({ action: z.literal("retest_ok") }),
  z.object({ action: z.literal("retest_fail"), what: CaseTextSchema }),
  z.object({ action: z.literal("reopen") }),
]);
export type CaseAction = z.infer<typeof CaseActionSchema>;
export type CaseActionInput = z.input<typeof CaseActionSchema>;

/** Ответ: тема после действия, созданная задача-черновик (если была) и новое обращение при reopen. */
export const CaseActionResultSchema = z.object({
  topic: RoomTopicSchema,
  task: TopicTaskSchema.nullable(),
  reopened: RoomTopicSchema.nullable(),
});
export type CaseActionResult = z.infer<typeof CaseActionResultSchema>;
