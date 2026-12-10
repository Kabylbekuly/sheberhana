import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AccountIdSchema,
  EngineAccountConfigSchema,
  EngineAccountsConfigSchema,
  EngineLimitHitSchema,
  PlanProviderSchema,
  RunSchema,
  accountIdOf,
  accountOrder,
  pickAccount,
} from "../src/index.ts";

const ref = (id: string) => ({ engine: "claude", account_id: id });
const run = {
  id: 1, project_id: 1, task_id: null, agent: "dev-1", role: "worker", engine: "claude",
  started: "2026-12-10 10:00:00", status: "done", exit_code: 0, seconds: 3,
};
const hit = {
  engine: "claude", text: "limit", time: "2026-12-10 10:00:00", until: "2026-12-10 15:00:00",
  until_known: true, project_id: 1, task_id: null, run_id: null, agent: "dev-1",
};

test("старые запуски, отказы и строки сводки без account_id валидны", () => {
  assert.equal(RunSchema.safeParse(run).success, true);
  assert.equal(EngineLimitHitSchema.safeParse(hit).success, true);
  const p = PlanProviderSchema.parse({ engine: "claude", status: "none", windows: [], max_pct: null, as_of: null });
  assert.equal(accountIdOf(p), "default");
});

test("два аккаунта одного движка различимы", () => {
  const a = PlanProviderSchema.parse({ engine: "claude", account_id: "work", account_label: "Рабочий", status: "none", windows: [], max_pct: null, as_of: null });
  const b = PlanProviderSchema.parse({ engine: "claude", account_id: "home", status: "none", windows: [], max_pct: null, as_of: null });
  assert.notEqual(accountIdOf(a), accountIdOf(b));
  assert.equal(RunSchema.parse({ ...run, account_id: "work" }).account_id, "work");
  assert.equal(EngineLimitHitSchema.parse({ ...hit, account_id: "home" }).account_id, "home");
});

test("плохой ID отклоняется", () => {
  for (const bad of ["", "../x", "a/b", "a\\b", ".", "..", "A", "a b", "é", "-a", "x".repeat(33), "a\0b", "a.b"]) {
    assert.equal(AccountIdSchema.safeParse(bad).success, false, JSON.stringify(bad));
    assert.equal(RunSchema.safeParse({ ...run, account_id: bad }).success, false);
  }
  assert.equal(AccountIdSchema.safeParse("work_2-b").success, true);
});

test("конфигурация: default зарезервирован, дубли и чужие поля отклоняются", () => {
  const ok = { engine: "claude", id: "work", label: "Рабочий", enabled: true };
  assert.equal(EngineAccountConfigSchema.safeParse(ok).success, true);
  assert.equal(EngineAccountConfigSchema.safeParse({ ...ok, id: "default" }).success, false);
  assert.equal(EngineAccountConfigSchema.safeParse({ ...ok, engine: "qwen" }).success, false);
  assert.equal(EngineAccountConfigSchema.safeParse({ ...ok, label: "a\nb" }).success, false);
  assert.equal(EngineAccountConfigSchema.safeParse({ ...ok, token: "x" }).success, false);
  assert.equal(EngineAccountConfigSchema.safeParse({ ...ok, path: "/tmp/x" }).success, false);
  assert.equal(EngineAccountsConfigSchema.safeParse([ok, { ...ok, label: "Другой" }]).success, false);
  assert.equal(EngineAccountsConfigSchema.safeParse([ok, { ...ok, engine: "codex" }]).success, true);
});

test("публичные типы не имеют секретных полей", () => {
  for (const s of [EngineAccountConfigSchema]) {
    const keys = Object.keys(s.shape);
    assert.deepEqual(keys.sort(), ["enabled", "engine", "id", "label"]);
  }
});

test("порядок: default первым, затем включённые по порядку массива", () => {
  const cfg = EngineAccountsConfigSchema.parse([
    { engine: "claude", id: "b", label: "B", enabled: true },
    { engine: "codex", id: "c", label: "C", enabled: true },
    { engine: "claude", id: "off", label: "Off", enabled: false },
    { engine: "claude", id: "a", label: "A", enabled: true },
  ]);
  assert.deepEqual(accountOrder("claude", cfg).map((r) => r.account_id), ["default", "b", "a"]);
  assert.deepEqual(accountOrder("qwen", cfg).map((r) => r.account_id), ["default"]);
});

test("pickAccount: порог, модельные окна, неизвестный процент, все недоступны", () => {
  const w = (used_pct: number | null, model?: string) => ({ used_pct, model });
  // первый на пороге (≥ 90) — берём второй
  let r = pickAccount("claude", [
    { ref: ref("default"), windows: [w(90)] },
    { ref: ref("work"), windows: [w(89.9)] },
  ], 90);
  assert.deepEqual(r, { kind: "picked", account: ref("work") });
  // неизвестный процент лимитом не считается
  r = pickAccount("claude", [{ ref: ref("default"), windows: [w(null)] }], 90);
  assert.equal(r.kind, "picked");
  // модельное окно учитывается только для своей модели
  const cands = [{ ref: ref("default"), windows: [w(95, "fable"), w(10)] }];
  assert.equal(pickAccount("claude", cands, 90, "fable").kind, "all_unavailable");
  assert.equal(pickAccount("claude", cands, 90, "sonnet").kind, "picked");
  assert.equal(pickAccount("claude", cands, 90).kind, "picked");
  // активный отказ
  r = pickAccount("claude", [{ ref: ref("default"), windows: [], hit: true }], 90);
  assert.deepEqual(r, { kind: "all_unavailable", engine: "claude", unavailable: [{ account: ref("default"), reason: "hit" }] });
  // все недоступны: движок не меняется, причины по каждому
  r = pickAccount("claude", [
    { ref: ref("default"), windows: [w(100)] },
    { ref: ref("work"), windows: [], hit: true },
    { ref: { engine: "codex", account_id: "default" }, windows: [] },
  ], 90);
  assert.deepEqual(r, {
    kind: "all_unavailable", engine: "claude",
    unavailable: [{ account: ref("default"), reason: "over_threshold" }, { account: ref("work"), reason: "hit" }],
  });
});
