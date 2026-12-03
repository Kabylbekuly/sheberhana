import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CreateRoomTopicSchema,
  MemberRoleSchema,
  PostRoomMessageSchema,
  ROLE_MENTIONS,
  ROOM_TEXT_MAX,
  RoomVoteSchema,
  ServerEventSchema,
  SetRoomMembersSchema,
  parseMentions,
} from "../src/index.ts";

// API чата команды (SPR-43-SERVER-ROOM_API): упоминания ролей, тела запросов и события room.*.

test("упоминания: русские и английские имена ролей, регистр и ё не важны, повторы и неизвестные — нет", () => {
  assert.deepEqual(parseMentions("@аналитик посмотри"), ["analyst"]);
  assert.deepEqual(parseMentions("@analyst look"), ["analyst"]);
  assert.deepEqual(parseMentions("@Аналитик, @ANALYST и @аналитик"), ["analyst"]);
  assert.deepEqual(parseMentions("@техлид @тестировщик @dev @ведущий @владелец @лид"), ["techlead", "tester", "dev", "moderator", "owner", "lead"]);
  assert.deepEqual(parseMentions("(@qa)"), ["tester"]);
  assert.deepEqual(parseMentions("@кто-нибудь @analystка"), []);
  // адрес почты и @@ — не упоминание
  assert.deepEqual(parseMentions("пиши на bob@analyst.ru или @@lead"), []);
  assert.deepEqual(parseMentions(""), []);
  // каждое имя ведёт на роль участника
  for (const role of Object.values(ROLE_MENTIONS)) assert.ok(MemberRoleSchema.safeParse(role).success, role);
  // у каждой роли есть английское имя, равное ей самой
  for (const role of MemberRoleSchema.options) assert.equal(ROLE_MENTIONS[role], role);
});

test("тела запросов: сообщение, тема, голос, участники", () => {
  assert.equal(PostRoomMessageSchema.parse({ text: "  привет " }).text, "привет");
  assert.equal(PostRoomMessageSchema.safeParse({ text: " " }).success, false);
  assert.equal(PostRoomMessageSchema.safeParse({ text: "x".repeat(ROOM_TEXT_MAX + 1) }).success, false);
  assert.equal(PostRoomMessageSchema.safeParse({ text: "x", topic: 0 }).success, false);

  assert.deepEqual(CreateRoomTopicSchema.parse({ kind: "case", title: " Баг " }), { kind: "case", title: "Баг", brief: "" });
  assert.equal(CreateRoomTopicSchema.safeParse({ kind: "bug", title: "x" }).success, false);

  assert.equal(RoomVoteSchema.safeParse({ value: 1 }).success, true);
  assert.equal(RoomVoteSchema.safeParse({ value: -1 }).success, false);
  assert.equal(RoomVoteSchema.safeParse({ value: -1, reason: "  " }).success, false);
  assert.equal(RoomVoteSchema.safeParse({ value: -1, reason: "дорого" }).success, true);

  assert.deepEqual(SetRoomMembersSchema.parse({ members: [{ agent_id: 1, role: "analyst" }] }).members, [{ agent_id: 1, role: "analyst", on_duty: false }]);
  assert.equal(SetRoomMembersSchema.safeParse({ members: [{ agent_id: 1, role: "owner" }] }).success, false);
  assert.equal(
    SetRoomMembersSchema.safeParse({
      members: [
        { agent_id: 1, role: "dev" },
        { agent_id: 1, role: "dev", on_duty: true },
      ],
    }).success,
    false,
  );
});

test("события room.message, room.topic, room.typing", () => {
  const message = {
    id: 1,
    room_id: 2,
    topic_id: null,
    author: "owner",
    author_role: "owner",
    text: "@аналитик",
    kind: "message",
    reply_to: null,
    source: "site",
    external_id: null,
    run_id: null,
    attachments: [],
    created: "2026-12-01 10:00:00",
    mentions: ["analyst"],
  };
  const ok = (e: unknown) => assert.deepEqual(ServerEventSchema.parse(e), e);
  ok({ type: "room.message", project_id: 1, room_id: 2, topic_num: null, message });
  ok({ type: "room.message", project_id: 1, room_id: 2, topic_num: 3, message: { ...message, topic_id: 5 } });
  assert.equal(ServerEventSchema.safeParse({ type: "room.message", project_id: 1, room_id: 2, topic_num: null, message: { ...message, mentions: ["boss"] } }).success, false);
  const topic = {
    id: 5,
    room_id: 2,
    num: 3,
    kind: "case",
    title: "Баг",
    status: "signal",
    author: "owner",
    owner: null,
    brief: "",
    due: null,
    conclusion: null,
    decision_num: null,
    plan_id: null,
    orchestra_id: null,
    severity: null,
    env: null,
    attempts: 0,
    reopened_from: null,
    created: "2026-12-01 10:00:00",
    updated: "2026-12-01 10:00:00",
    closed: null,
    code: "BUG-3",
  };
  ok({ type: "room.topic", project_id: 1, room_id: 2, topic });
  ok({ type: "room.typing", project_id: 1, room_id: 2, topic_num: 3, writing: ["agent:7"] });
  ok({ type: "room.typing", project_id: 1, room_id: 2, topic_num: null, writing: [] });
});
