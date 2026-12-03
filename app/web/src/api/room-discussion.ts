/**
 * Обсуждение в чате команды (docs/TEAM-CHAT.md, «Обсуждение: от темы до вывода»): предложения и голоса
 * (`server/src/api/rooms.ts`), «Принять» / «Доработать» / «Отложить» (`server/src/api/rooms-discussion.ts`).
 * Ключи запросов — общие с чатом (`roomsKeys` в `api/rooms.ts`): карточка темы перечитывается целиком.
 */
import { ProposalViewSchema, RoomTopicSchema } from "@sheberhana/shared";
import type { AcceptDiscussionInput, CreateRoomProposalInput, DropDiscussion, ProposalView, ReworkDiscussion, RoomTopic, RoomVote } from "@sheberhana/shared";
import { P, request } from "./client.ts";

const R = (pid: number) => `${P(pid)}/room`;

/** Предложение в обсуждении `num` от владельца. */
export const proposeInDiscussion = (pid: number, num: number, body: CreateRoomProposalInput): Promise<ProposalView> =>
  request(ProposalViewSchema, "POST", `${R(pid)}/topics/${num}/proposals`, body);

/** Голос владельца за предложение (id предложения, не номер): +1 или −1 с причиной. */
export const voteProposal = (pid: number, id: number, body: RoomVote): Promise<ProposalView> =>
  request(ProposalViewSchema, "POST", `${R(pid)}/proposals/${id}/vote`, body);

/** «Принять» вывод: решение в базе и следующий шаг `next` (задачи через техлида, оркестр, ничего). */
export const acceptDiscussion = (pid: number, num: number, body: AcceptDiscussionInput): Promise<RoomTopic> =>
  request(RoomTopicSchema, "POST", `${R(pid)}/topics/${num}/accept`, body);

/** «Доработать»: вывод назад в «идеи» с комментарием. */
export const reworkDiscussion = (pid: number, num: number, body: ReworkDiscussion): Promise<RoomTopic> =>
  request(RoomTopicSchema, "POST", `${R(pid)}/topics/${num}/rework`, body);

/** «Отложить…»: обсуждение → «снято» с причиной. */
export const dropDiscussion = (pid: number, num: number, body: DropDiscussion): Promise<RoomTopic> =>
  request(RoomTopicSchema, "POST", `${R(pid)}/topics/${num}/drop`, body);
