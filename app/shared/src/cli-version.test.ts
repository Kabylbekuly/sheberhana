import { test } from "node:test";
import assert from "node:assert/strict";
import { AttentionKindSchema, AttentionItemSchema } from "./dashboard.ts";
import { EngineInfoSchema, EngineCliUpdateResultSchema } from "./engine.ts";

test("EngineInfo: старый ответ проходит, новые поля разбираются", () => {
  assert.ok(EngineInfoSchema.safeParse({ name: "claude", installed: true }).success);
  const r = EngineInfoSchema.parse({ name: "claude", installed: true, version: "1.0.0", required_version: "2.0.0", outdated: true, update_command: "npm i -g x" });
  assert.equal(r.outdated, true);
  assert.equal(r.required_version, "2.0.0");
});

test("cli_outdated есть в AttentionKind, поля пункта необязательны", () => {
  assert.ok(AttentionKindSchema.safeParse("cli_outdated").success);
  const shape = AttentionItemSchema.shape;
  assert.ok("cli_installed" in shape && "cli_required" in shape && "cli_update_command" in shape);
});

test("EngineCliUpdateResult", () => {
  assert.ok(EngineCliUpdateResultSchema.safeParse({ name: "claude", ok: true, message: "ok" }).success);
  assert.equal(EngineCliUpdateResultSchema.parse({ name: "c", ok: true, message: "m", version: "2" }).version, "2");
  assert.ok(!EngineCliUpdateResultSchema.safeParse({ name: "c" }).success);
});
