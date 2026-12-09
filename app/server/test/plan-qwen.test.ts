import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db/index.ts";
import { parseQwenModels } from "../src/quota/plan-qwen.ts";
import { configurePlanUsage, refreshPlanUsage } from "../src/quota/plan-cache.ts";
import { buildPlanUsage } from "../src/quota/plan-usage.ts";

// qwen процента лимита не отдаёт; `qwen --list-models` показывает, жив ли вход в подписку.

const NOW = new Date("2026-12-09T08:00:00Z");

test("parseQwenModels: «no models available» — входа нет; список моделей — вход есть", () => {
  assert.deepEqual(parseQwenModels("Warning: no models available.\n"), { signedIn: false, models: 0 });
  assert.deepEqual(parseQwenModels("Available models:\nqwen4-max\nqwen4-coder\n"), { signedIn: true, models: 2 });
  assert.deepEqual(parseQwenModels("\n"), { signedIn: false, models: 0 });
  // строка заголовка таблицы — не модель
  assert.deepEqual(parseQwenModels("MODEL      DESCRIPTION\nqwen4-max  flagship\n"), { signedIn: true, models: 1 });
  assert.deepEqual(parseQwenModels("MODEL\n"), { signedIn: false, models: 0 });
});

async function qwenWith(run: () => Promise<string>) {
  const db = openDb(":memory:");
  configurePlanUsage({ qwen: run });
  try {
    await refreshPlanUsage();
    return buildPlanUsage(db, NOW).providers.find((p) => p.engine === "qwen")!;
  } finally {
    configurePlanUsage({});
  }
}

test("сводка: вход слетел — qwen с ошибкой и подсказкой, что делать", async () => {
  const q = await qwenWith(async () => "Warning: no models available.\n");
  assert.equal(q.status, "error");
  // окно auth_lost на 100%: выбор агента пропускает qwen, пока владелец не войдёт
  assert.equal(q.max_pct, 100);
  assert.deepEqual(q.windows.map((w) => [w.id, w.used_pct, w.resets_at]), [["auth_lost", 100, null]]);
  assert.match(q.reason ?? "", /вход в подписку qwen слетел.*\/auth/);
});

test("сводка: вход в порядке — без процента, с пояснением; команда упала — ошибка с её текстом", async () => {
  const ok = await qwenWith(async () => "qwen4-max\n");
  assert.equal(ok.status, "none");
  assert.match(ok.reason ?? "", /вход в подписку в порядке/);
  const err = await qwenWith(async () => Promise.reject(new Error("qwen не установлен")));
  assert.equal(err.status, "error");
  assert.match(err.reason ?? "", /qwen не установлен/);
});

test("отказ движка по лимиту: окно limit_hit 100% до сброса, выбор агента видит 100%; после сброса — нет", async () => {
  const { setLimitHit } = await import("../src/db/quota.ts");
  const { planPctFor } = await import("../src/quota/plan-usage.ts");
  const db = openDb(":memory:");
  configurePlanUsage({ qwen: async () => "qwen4-max\n" });
  try {
    await refreshPlanUsage();
    setLimitHit(db, {
      engine: "qwen",
      text: "You've used up your weekly credits.",
      time: "2026-12-09 12:00:00",
      until: "2026-12-12 16:00:00",
      until_known: true,
      project_id: 1,
      task_id: "SPR-1-X-A",
      run_id: 1,
      agent: "swarm-1",
    });
    const q = buildPlanUsage(db, NOW).providers.find((p) => p.engine === "qwen")!;
    assert.equal(q.status, "ok");
    assert.equal(q.max_pct, 100);
    assert.deepEqual(q.windows.map((w) => [w.id, w.used_pct, w.resets_at]), [["limit_hit", 100, "2026-12-12 16:00:00"]]);
    assert.match(q.reason ?? "", /отказал по лимиту 2026-12-09 12:00: сброс 2026-12-12 16:00/);
    assert.equal(planPctFor(db, "qwen", "qwen4-max", NOW), 100);
    // остальные движки отказ qwen не задевает
    assert.equal(buildPlanUsage(db, NOW).providers.find((p) => p.engine === "codex")!.windows.some((w) => w.id === "limit_hit"), false);
    // сброс прошёл — окна нет, процента снова нет
    const later = new Date("2026-12-14T12:00:00Z");
    assert.equal(planPctFor(db, "qwen", "qwen4-max", later), undefined);
  } finally {
    configurePlanUsage({});
  }
});

const AUTH_HIT = {
  engine: "qwen",
  text: "session_changed: Your login credentials are no longer valid. Run /auth to sign in again.",
  time: "2026-12-09 12:00:00",
  until: "2026-12-10 12:00:00",
  until_known: false,
  project_id: 1,
  task_id: "SPR-1-X-A",
  run_id: 1,
  agent: "swarm-1",
  kind: "auth" as const,
};

test("запуск отказал из-за входа: окно auth_lost 100%, пока сводка не видит вход; увидела позже отказа — отказ снят", async () => {
  const { setLimitHit, getLimitHit } = await import("../src/db/quota.ts");
  const { planPctFor } = await import("../src/quota/plan-usage.ts");
  const db = openDb(":memory:");
  // сводка ещё не обновлялась (кэша нет) — отказ держит qwen
  configurePlanUsage({});
  setLimitHit(db, AUTH_HIT);
  const q = buildPlanUsage(db, NOW).providers.find((p) => p.engine === "qwen")!;
  assert.equal(q.status, "error");
  assert.deepEqual(q.windows.map((w) => w.id), ["auth_lost"]);
  assert.match(q.reason ?? "", /вход в подписку слетел 2026-12-09 12:00.*войдите заново/);
  assert.equal(planPctFor(db, "qwen", "qwen4-max", NOW), 100);
  assert.ok(getLimitHit(db, "qwen"));

  // сводка обновилась после отказа и видит модели — вход восстановлен, отказ снят из базы
  configurePlanUsage({ qwen: async () => "qwen4-max\n" });
  try {
    await refreshPlanUsage();
    const ok = buildPlanUsage(db, NOW).providers.find((p) => p.engine === "qwen")!;
    assert.equal(ok.status, "none");
    assert.deepEqual(ok.windows, []);
    assert.equal(getLimitHit(db, "qwen"), undefined);
  } finally {
    configurePlanUsage({});
  }
});

test("отказ по входу при слетевшем входе в сводке: одно окно auth_lost, не два", async () => {
  const { setLimitHit } = await import("../src/db/quota.ts");
  const db = openDb(":memory:");
  configurePlanUsage({ qwen: async () => "Warning: no models available.\n" });
  try {
    await refreshPlanUsage();
    setLimitHit(db, AUTH_HIT);
    const q = buildPlanUsage(db, NOW).providers.find((p) => p.engine === "qwen")!;
    assert.deepEqual(q.windows.map((w) => w.id), ["auth_lost"]);
  } finally {
    configurePlanUsage({});
  }
});
