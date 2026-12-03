import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateRoomInviteSchema, MemberRoleSchema, ROOM_ROLE_TITLES } from "../src/index.ts";

// Схемы связи чата проекта с Telegram (SPR-45-SERVER-TG_ROOM_LINK).

test("приглашение: имя обрезается; пустое, зарезервированное имя и роль owner — отказ", () => {
  assert.deepEqual(CreateRoomInviteSchema.parse({ name: "  Аня ", role: "tester" }), { name: "Аня", role: "tester" });
  for (const bad of [
    { name: " ", role: "tester" },
    { name: "Owner", role: "dev" },
    { name: "agent:5", role: "dev" },
    { name: "system", role: "dev" },
    { name: "Аня", role: "owner" },
    { name: "x".repeat(101), role: "dev" },
  ]) {
    assert.equal(CreateRoomInviteSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

test("у каждой роли есть название по-русски", () => {
  for (const r of MemberRoleSchema.options) assert.ok(ROOM_ROLE_TITLES[r], r);
  assert.equal(ROOM_ROLE_TITLES.tester, "тестировщик");
});
