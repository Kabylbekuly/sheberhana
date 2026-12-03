import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateRoleSchema, ROLE_KEY_RE, STARTUP_ROLES, UpdateRoleSchema } from "../src/index.ts";

test("набор по умолчанию: роли, уникальные ключи, инструкции 4–7 строк", () => {
  assert.ok(STARTUP_ROLES.length >= 19);
  assert.equal(new Set(STARTUP_ROLES.map((r) => r.key)).size, STARTUP_ROLES.length);
  assert.deepEqual(
    STARTUP_ROLES.slice(0, 5).map((r) => r.key),
    ["ceo", "product", "cto", "techlead", "devlead"],
  );
  for (const r of STARTUP_ROLES) {
    assert.match(r.key, ROLE_KEY_RE);
    assert.ok(r.title && r.summary);
    const n = r.instruction.split("\n").length;
    assert.ok(n >= 4 && n <= 7, `${r.key}: ${n} строк`);
    assert.ok(r.instruction.length <= 4000);
  }
});

test("создание роли: ключ латиницей, инструкция до 4000", () => {
  assert.ok(CreateRoleSchema.safeParse({ key: "my-role", title: "Моя", rights: "worker" }).success);
  assert.ok(!CreateRoleSchema.safeParse({ key: "Моя", title: "Моя", rights: "worker" }).success);
  assert.ok(!CreateRoleSchema.safeParse({ key: "1a", title: "x", rights: "worker" }).success);
  assert.ok(!CreateRoleSchema.safeParse({ key: "a", title: "x", rights: "boss" }).success);
  assert.ok(!CreateRoleSchema.safeParse({ key: "a", title: "x", rights: "lead", instruction: "x".repeat(4001) }).success);
});

test("правка роли: пустая и с лишними полями — ошибка", () => {
  assert.ok(!UpdateRoleSchema.safeParse({}).success);
  assert.ok(!UpdateRoleSchema.safeParse({ key: "x" }).success);
  assert.ok(UpdateRoleSchema.safeParse({ instruction: "x" }).success);
});
