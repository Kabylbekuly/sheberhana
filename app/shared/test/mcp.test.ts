import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateMcpKeySchema, MCP_LEVEL_RANK, McpLevelSchema, UpdateMcpKeySchema } from "../src/index.ts";

test("уровни MCP: read < write < manage", () => {
  assert.deepEqual(McpLevelSchema.options, ["read", "write", "manage"]);
  assert.ok(MCP_LEVEL_RANK.read < MCP_LEVEL_RANK.write && MCP_LEVEL_RANK.write < MCP_LEVEL_RANK.manage);
});

test("создание ключа: режим по умолчанию ask, пустое имя и чужой уровень — ошибка", () => {
  for (const level of ["read", "write", "manage"]) {
    assert.equal(CreateMcpKeySchema.parse({ name: " бот ", level }).mode, "ask");
    assert.equal(CreateMcpKeySchema.parse({ name: "бот", level, mode: "auto" }).mode, "auto");
  }
  assert.equal(CreateMcpKeySchema.parse({ name: "бот", level: "read" }).name, "бот");
  assert.equal(CreateMcpKeySchema.safeParse({ name: " ", level: "read" }).success, false);
  assert.equal(CreateMcpKeySchema.safeParse({ name: "x", level: "root" }).success, false);
  assert.equal(UpdateMcpKeySchema.safeParse({ key_hash: "x" }).success, false);
  assert.deepEqual(UpdateMcpKeySchema.parse({}), {});
});
