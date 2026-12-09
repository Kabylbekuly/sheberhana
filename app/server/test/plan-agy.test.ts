import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { agyGroupKey, parseAgyUsage } from "../src/quota/plan-agy.ts";
import { configurePlanUsage, refreshPlanUsage } from "../src/quota/plan-cache.ts";
import { buildPlanUsage, planPctFor, windowsForModel } from "../src/quota/plan-usage.ts";

// Лимит подписки Antigravity из `agy -p /usage --output-format json` (как в Orca): группы моделей и их окна.

const FIX = path.join(import.meta.dirname, "fixtures", "plan-usage", "agy-usage.json");
const TEXT = fs.readFileSync(FIX, "utf8");
const NOW = new Date("2026-12-09T08:00:00Z");

test("parseAgyUsage: окна групп с процентом использования, сбросом и привязкой к моделям группы", () => {
  const { windows, reason } = parseAgyUsage(TEXT);
  assert.equal(reason, undefined);
  assert.deepEqual(
    windows.map((w) => [w.id, w.model, w.used_pct, w.minutes, w.source]),
    [
      ["seven_day:gemini", "Gemini", 98, 10080, "cli"],
      ["five_hour:gemini", "Gemini", 100, 300, "cli"],
      ["seven_day:claude|gpt", "Claude and GPT", 50, 10080, "cli"],
      ["five_hour:claude|gpt", "Claude and GPT", 0, 300, "cli"],
    ],
  );
  assert.equal(windows[1]!.resets_at, nowSecond(new Date("2026-12-09T14:22:03Z")));
  assert.equal(windows[3]!.resets_at, null);
});

test("parseAgyUsage: не JSON и без групп — пусто с причиной", () => {
  assert.match(parseAgyUsage("Error: not signed in").reason ?? "", /не JSON/);
  assert.match(parseAgyUsage('{"status":"SUCCESS"}').reason ?? "", /не прислал групп/);
  assert.match(parseAgyUsage('{"command":{"data":{"groups":[{"name":"X","buckets":[{"window":"weekly"}]}]}}}').reason ?? "", /окон/);
});

test("agyGroupKey: ключ для сравнения с моделью агента", () => {
  assert.equal(agyGroupKey("Gemini Models"), "gemini");
  assert.equal(agyGroupKey("Claude and GPT models"), "claude|gpt");
  assert.equal(agyGroupKey("Other Models"), "other");
});

test("сводка и выбор агента: agy на Gemini упёрся в 5 часов — 100%, на Claude/GPT через agy — 50%", async () => {
  const db = openDb(":memory:");
  configurePlanUsage({ agy: async () => TEXT });
  try {
    await refreshPlanUsage();
    const agy = buildPlanUsage(db, NOW).providers.find((p) => p.engine === "antigravity")!;
    assert.equal(agy.status, "ok");
    assert.equal(agy.max_pct, 100);
    assert.equal(planPctFor(db, "antigravity", "gemini-4-neon-high", NOW), 100);
    assert.equal(planPctFor(db, "antigravity", "claude-opus-5-5", NOW), 50);
    assert.equal(planPctFor(db, "antigravity", "gpt-6-astra", NOW), 50);
    assert.equal(planPctFor(db, "antigravity", undefined, NOW), undefined);
    assert.deepEqual(
      windowsForModel(agy.windows, "gemini-4-carbon-high").map((w) => w.id),
      ["seven_day:gemini", "five_hour:gemini"],
    );
  } finally {
    configurePlanUsage({});
  }
});

test("agy /usage упал — antigravity с ошибкой и причиной, выбор агента без данных", async () => {
  const db = openDb(":memory:");
  configurePlanUsage({ agy: async () => Promise.reject(new Error("agy не установлен")) });
  try {
    await refreshPlanUsage();
    const agy = buildPlanUsage(db, NOW).providers.find((p) => p.engine === "antigravity")!;
    assert.equal(agy.status, "error");
    assert.match(agy.reason ?? "", /agy не установлен/);
    assert.equal(planPctFor(db, "antigravity", "gemini-4-neon-high", NOW), undefined);
  } finally {
    configurePlanUsage({});
  }
});
