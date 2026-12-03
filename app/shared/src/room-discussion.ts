import { z } from "zod";
import { MemberRoleSchema, ROOM_REASON_MAX, ROOM_TEXT_MAX, VoteValueSchema } from "./room.ts";

// Обсуждение в чате команды (docs/TEAM-CHAT.md, «Обсуждение: от темы до вывода»): тела запросов «Принять»,
// «Доработать» и «Отложить» (маршруты server/src/api/rooms-discussion.ts).

/** Что сделать после «Принять»: задачи через техлида (быстрая задача), идея в оркестр или ничего. */
export const DiscussionNextSchema = z.enum(["tasks", "orchestra", "none"]);
export type DiscussionNext = z.infer<typeof DiscussionNextSchema>;

/** POST …/room/topics/:num/accept — принять вывод (только человек). */
export const AcceptDiscussionSchema = z.object({ next: DiscussionNextSchema.default("none") });
export type AcceptDiscussion = z.infer<typeof AcceptDiscussionSchema>;
export type AcceptDiscussionInput = z.input<typeof AcceptDiscussionSchema>;

/** POST …/room/topics/:num/rework — вернуть в «идеи» с комментарием владельца. */
export const ReworkDiscussionSchema = z.object({ comment: z.string().trim().min(1).max(ROOM_TEXT_MAX) });
export type ReworkDiscussion = z.infer<typeof ReworkDiscussionSchema>;

/** POST …/room/topics/:num/drop — отложить обсуждение с причиной. */
export const DropDiscussionSchema = z.object({ reason: z.string().trim().min(1).max(ROOM_REASON_MAX) });
export type DropDiscussion = z.infer<typeof DropDiscussionSchema>;

// Действия агентов в обсуждении (server/src/rooms/discussion-actions.ts): поля действий vote, invite/floor,
// merge_proposals, reject_proposal и conclude. Действие propose — те же поля, что CreateRoomProposalSchema.

/** vote: голос агента за предложение П-num; −1 только с причиной. */
export const DiscussionVoteActionSchema = z
  .object({ num: z.number().int().positive(), value: VoteValueSchema, reason: z.string().trim().max(ROOM_REASON_MAX).optional() })
  .refine((v) => v.value === 1 || (v.reason ?? "") !== "", { message: "голос против без причины", path: ["reason"] });
export type DiscussionVoteAction = z.infer<typeof DiscussionVoteActionSchema>;

/** invite / floor: роли, до max штук. */
export const discussionRolesActionSchema = (max: number) => z.object({ roles: z.array(MemberRoleSchema).min(1).max(max) });

/** merge_proposals: П-from войдёт в П-into. */
export const DiscussionMergeActionSchema = z.object({ from: z.number().int().positive(), into: z.number().int().positive() });
export type DiscussionMergeAction = z.infer<typeof DiscussionMergeActionSchema>;

/** reject_proposal: отбросить П-num с причиной. */
export const DiscussionRejectActionSchema = z.object({ num: z.number().int().positive(), reason: z.string().trim().min(1).max(ROOM_REASON_MAX) });
export type DiscussionRejectAction = z.infer<typeof DiscussionRejectActionSchema>;

const ConclusionPartSchema = z.string().trim().max(ROOM_TEXT_MAX / 4);

/** conclude: разделы вывода по шаблону docs/TEAM-CHAT.md («Решили» обязателен). */
export const ConclusionPartsSchema = z.object({
  decided: ConclusionPartSchema.min(1),
  rejected: ConclusionPartSchema.default(""),
  open: ConclusionPartSchema.default(""),
  next: ConclusionPartSchema.default(""),
});
export type ConclusionPartsInput = z.input<typeof ConclusionPartsSchema>;
