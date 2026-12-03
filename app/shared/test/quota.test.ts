import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ENGINE_LIMIT,
  EMPTY_ENGINE_LIMITS,
  EngineLimitHitSchema,
  EngineLimitSchema,
  EngineLimitsSchema,
  QUOTA_ENGINES,
  QUOTA_WARN_SHARE,
  QuotaSchema,
  quotaLevel,
  worstLevel,
} from "../src/index.ts";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.equal(schema.safeParse(v).success, true);
const bad = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.equal(schema.safeParse(v).success, false);

const limit = { ...DEFAULT_ENGINE_LIMIT, window_tokens: 1000, window_usd: 2.5, week_tokens: 9000, week_usd: 20 };

test("константы", () => {
  for (const e of ["claude", "codex", "antigravity"]) assert.ok((QUOTA_ENGINES as readonly string[]).includes(e), e);
  assert.equal(QUOTA_WARN_SHARE, 0.8);
});

test("EngineLimitsSchema: принимает и отклоняет", () => {
  ok(EngineLimitsSchema, { engines: {} });
  ok(EngineLimitsSchema, EMPTY_ENGINE_LIMITS);
  ok(EngineLimitsSchema, { engines: { claude: limit } });
  bad(EngineLimitsSchema, { engines: { Claude: limit } });
  bad(EngineLimitsSchema, { engines: { claude: { ...limit, window_hours: 0 } } });
  bad(EngineLimitsSchema, { engines: { claude: { ...limit, window_tokens: 0 } } });
  bad(EngineLimitsSchema, { engines: { claude: { ...limit, window_usd: -1 } } });
  bad(EngineLimitsSchema, { engines: { claude: { ...limit, week_start: { weekday: 0, time: "00:00" } } } });
  bad(EngineLimitsSchema, { engines: { claude: { ...limit, week_start: { weekday: 8, time: "00:00" } } } });
  bad(EngineLimitsSchema, { engines: { claude: { ...limit, week_start: { weekday: 1, time: "24:00" } } } });
});

test("DEFAULT_ENGINE_LIMIT", () => {
  ok(EngineLimitSchema, DEFAULT_ENGINE_LIMIT);
  assert.equal(DEFAULT_ENGINE_LIMIT.window_hours, 5);
  bad(EngineLimitSchema, { ...DEFAULT_ENGINE_LIMIT, window_hours: 169 });
});

const hit = {
  engine: "claude",
  text: "usage limit reached",
  time: "2026-11-25 21:00:00",
  until: "2026-11-26 02:00:00",
  until_known: false,
  project_id: 1,
  task_id: null,
  run_id: 5,
  agent: "dev-1",
};

const period = {
  since: null,
  resets_at: null,
  spent_tokens: 0,
  spent_usd: 0,
  limit_tokens: null,
  limit_usd: null,
  left_tokens: null,
  left_usd: null,
  share: null,
  level: "none",
};

test("EngineLimitHitSchema и QuotaSchema", () => {
  ok(EngineLimitHitSchema, hit);
  bad(EngineLimitHitSchema, { ...hit, text: "x".repeat(501) });
  const q = {
    now: "2026-11-25 21:30:00",
    engines: [
      {
        engine: "claude",
        configured: true,
        window_hours: 5,
        window: { ...period, since: "2026-11-25 20:00:00", resets_at: "2026-11-26 01:00:00", spent_tokens: 900, limit_tokens: 1000, left_tokens: 100, share: 0.9, level: "warn" },
        week: period,
        level: "over",
        hit,
      },
    ],
  };
  ok(QuotaSchema, q);
  bad(QuotaSchema, { ...q, now: "вчера" });
});

test("quotaLevel и worstLevel", () => {
  assert.equal(quotaLevel(null), "none");
  assert.equal(quotaLevel(0), "ok");
  assert.equal(quotaLevel(0.79), "ok");
  assert.equal(quotaLevel(0.8), "warn");
  assert.equal(quotaLevel(1), "over");
  assert.equal(quotaLevel(1.5), "over");
  assert.equal(worstLevel("ok", "warn", "none"), "warn");
  assert.equal(worstLevel(), "none");
  assert.equal(worstLevel("none", "over", "warn"), "over");
});
