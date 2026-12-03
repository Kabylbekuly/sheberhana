import { test } from "node:test";
import assert from "node:assert/strict";
import { AuditActorSchema, CreateUserSchema, PatchUserSchema, PutProjectMembersSchema, TaskEventSchema, parseUserWho, userWho } from "../src/index.ts";

// Схемы людей и участников проектов (SPR-46-SERVER-USERS).

test("подпись user:<id>: туда и обратно; чужие подписи — null; годится как actor журнала действий", () => {
  assert.equal(userWho(7), "user:7");
  assert.equal(parseUserWho("user:7"), 7);
  for (const bad of ["owner", "user:", "user:0", "user:07", "user:x", "agent:user:7", " user:7"]) assert.equal(parseUserWho(bad), null, bad);
  assert.equal(AuditActorSchema.safeParse("user:7").success, true);
  assert.equal(AuditActorSchema.safeParse("user:abc").success, false);
});

test("создание и правка человека: имя обрезается, пустое и лишние поля — отказ; правка без полей — отказ", () => {
  assert.deepEqual(CreateUserSchema.parse({ name: "  Аня " }), { name: "Аня" });
  assert.equal(CreateUserSchema.safeParse({ name: "  " }).success, false);
  assert.equal(CreateUserSchema.safeParse({ name: "x".repeat(101) }).success, false);
  assert.equal(CreateUserSchema.safeParse({ name: "Аня", telegram_user_id: 5 }).success, false);
  assert.deepEqual(PatchUserSchema.parse({ disabled: true }), { disabled: true });
  assert.equal(PatchUserSchema.safeParse({}).success, false);
});

test("участники проекта: роли owner/member/viewer, повтор человека — отказ", () => {
  assert.equal(PutProjectMembersSchema.safeParse({ members: [{ user_id: 2, role: "viewer" }] }).success, true);
  assert.equal(PutProjectMembersSchema.safeParse({ members: [{ user_id: 2, role: "admin" }] }).success, false);
  assert.equal(
    PutProjectMembersSchema.safeParse({ members: [{ user_id: 2, role: "member" }, { user_id: 2, role: "viewer" }] }).success,
    false,
  );
});

test("запись журнала задачи: who_name необязателен", () => {
  const base = { id: 1, task_id: "SPR-1-SERVER-X", time: "2026-12-02 10:00", who: "user:2", text: "t" };
  assert.equal(TaskEventSchema.parse(base).who_name, undefined);
  assert.equal(TaskEventSchema.parse({ ...base, who_name: "Аня" }).who_name, "Аня");
});
