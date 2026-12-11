import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_FAIL_RULE,
  DEFAULT_FALLBACK,
  DEFAULT_RELIABILITY_SETTINGS,
  EMPTY_PROJECT_FALLBACK,
  EngineReliabilitySchema,
  FAIL_RULE_PROBE_HOURS,
  FAILURE_KINDS,
  FALLBACK_LINKS_MAX,
  FALLBACK_MODEL_MAX,
  FailRuleSettingsSchema,
  FallbackChainSchema,
  FallbackLinkSchema,
  FallbackSourceSchema,
  FallbackViewSchema,
  FailureKindSchema,
  LastFailureSchema,
  ProjectFallbackSchema,
  RELIABILITY_KEY_MAX,
  RELIABILITY_OVERRIDES_MAX,
  ReliabilityKeySchema,
  ReliabilityOverrideSchema,
  ReliabilitySettingsSchema,
  ReliabilitySourceSchema,
  failRuleOf,
  reliabilityKey,
} from "../src/index.ts";

function assertFailAt(
  schema: { safeParse(v: unknown): { success: true } | { success: false; error: { issues: { path: PropertyKey[]; code: string }[] } } },
  value: unknown,
  expectedPath: PropertyKey[],
  expectedCode?: string,
) {
  const res = schema.safeParse(value);
  assert.equal(res.success, false, `ожидался отказ для ${JSON.stringify(value)}`);
  const match = res.error.issues.find(
    (issue) =>
      issue.path.length === expectedPath.length &&
      issue.path.every((p, i) => p === expectedPath[i]) &&
      (expectedCode === undefined || issue.code === expectedCode),
  );
  assert.ok(
    match,
    `ожидалась ошибка по пути ${JSON.stringify(expectedPath)}${expectedCode ? ` (код ${expectedCode})` : ""}, получено: ${JSON.stringify(res.error.issues)}`,
  );
}

test("reliabilityKey: склейка engine/model и пустая модель", () => {
  assert.equal(reliabilityKey("claude", "claude-opus-5-5"), "claude/claude-opus-5-5");
  assert.equal(reliabilityKey("claude", ""), "claude/");
  assert.equal(reliabilityKey("claude"), "claude/");
  assert.equal(reliabilityKey("claude", undefined), "claude/");
  assert.equal(reliabilityKey("claude", null), "claude/");
  assert.equal(reliabilityKey("claude", "   "), "claude/");
  assert.equal(reliabilityKey(" codex ", " gpt-5 "), "codex/gpt-5");
});

test("FallbackLinkSchema: движок, необязательная модель, trim и длина 1..100", () => {
  assert.deepEqual(FallbackLinkSchema.parse({ engine: "claude" }), { engine: "claude" });
  assert.deepEqual(FallbackLinkSchema.parse({ engine: "claude_api", model: "  claude-sonnet-5-5  " }), {
    engine: "claude_api",
    model: "claude-sonnet-5-5",
  });
  assert.deepEqual(FallbackLinkSchema.parse({ engine: "codex", model: "a".repeat(FALLBACK_MODEL_MAX) }), {
    engine: "codex",
    model: "a".repeat(FALLBACK_MODEL_MAX),
  });

  assertFailAt(FallbackLinkSchema, { engine: "" }, ["engine"], "invalid_format");
  assertFailAt(FallbackLinkSchema, { engine: "Claude" }, ["engine"], "invalid_format");
  assertFailAt(FallbackLinkSchema, { engine: "claude/sonnet" }, ["engine"], "invalid_format");
  assertFailAt(FallbackLinkSchema, { engine: "a".repeat(33) }, ["engine"], "invalid_format");
  assertFailAt(FallbackLinkSchema, { engine: "claude", model: "" }, ["model"], "too_small");
  assertFailAt(FallbackLinkSchema, { engine: "claude", model: "   " }, ["model"], "too_small");
  assertFailAt(FallbackLinkSchema, { engine: "claude", model: "a".repeat(FALLBACK_MODEL_MAX + 1) }, ["model"], "too_big");
});

test("FallbackChainSchema: границы links (0..8), запрет повторов и retries (1..3)", () => {
  assert.deepEqual(FallbackChainSchema.parse(DEFAULT_FALLBACK), { links: [], retries: 1 });

  const eightLinks = Array.from({ length: FALLBACK_LINKS_MAX }, (_, i) => ({ engine: "claude", model: `m-${i}` }));
  assert.equal(FallbackChainSchema.parse({ links: eightLinks, retries: 3 }).links.length, 8);

  // 9 звеньев — отказ
  const nineLinks = [...eightLinks, { engine: "codex", model: "m-8" }];
  assertFailAt(FallbackChainSchema, { links: nineLinks, retries: 1 }, ["links"], "too_big");

  // Один движок с разными моделями (и без модели) — допустимо; разные движки с одной моделью — допустимо
  assert.ok(
    FallbackChainSchema.safeParse({
      links: [
        { engine: "claude" },
        { engine: "claude", model: "sonnet" },
        { engine: "codex", model: "sonnet" },
      ],
      retries: 2,
    }).success,
  );

  // Повтор пары engine+model — отказ (включая пробелы вокруг модели и два звена без модели)
  assertFailAt(
    FallbackChainSchema,
    {
      links: [
        { engine: "claude", model: "sonnet" },
        { engine: "claude", model: " sonnet " },
      ],
      retries: 1,
    },
    ["links"],
    "custom",
  );
  assertFailAt(
    FallbackChainSchema,
    { links: [{ engine: "codex" }, { engine: "codex" }], retries: 1 },
    ["links"],
    "custom",
  );

  // Границы retries: 0 и 4, дробное — отказ
  assertFailAt(FallbackChainSchema, { links: [], retries: 0 }, ["retries"], "too_small");
  assertFailAt(FallbackChainSchema, { links: [], retries: 4 }, ["retries"], "too_big");
  assertFailAt(FallbackChainSchema, { links: [], retries: 1.5 }, ["retries"], "invalid_type");
});

test("ProjectFallbackSchema и FallbackViewSchema", () => {
  assert.deepEqual(ProjectFallbackSchema.parse(EMPTY_PROJECT_FALLBACK), { links: null, retries: null });
  assert.deepEqual(ProjectFallbackSchema.parse({ links: [], retries: null }), { links: [], retries: null });
  assert.deepEqual(ProjectFallbackSchema.parse({ links: null, retries: 2 }), { links: null, retries: 2 });
  assert.deepEqual(ProjectFallbackSchema.parse({ links: [{ engine: "codex" }], retries: 3 }), {
    links: [{ engine: "codex" }],
    retries: 3,
  });

  // Ограничения на не-null поля проекта те же, что в общей цепочке
  const nineLinks = Array.from({ length: 9 }, (_, i) => ({ engine: "claude", model: `m-${i}` }));
  assertFailAt(ProjectFallbackSchema, { links: nineLinks, retries: null }, ["links"], "too_big");
  assertFailAt(
    ProjectFallbackSchema,
    { links: [{ engine: "claude" }, { engine: "claude" }], retries: null },
    ["links"],
    "custom",
  );
  assertFailAt(ProjectFallbackSchema, { links: null, retries: 0 }, ["retries"], "too_small");
  assertFailAt(ProjectFallbackSchema, { links: null, retries: 4 }, ["retries"], "too_big");

  assert.equal(FallbackSourceSchema.parse("project"), "project");
  assert.equal(FallbackSourceSchema.parse("global"), "global");
  assertFailAt(FallbackSourceSchema, "none", [], "invalid_value");

  const view = {
    project: { links: [{ engine: "codex" }], retries: null },
    global: { links: [{ engine: "claude" }], retries: 2 },
    effective: { links: [{ engine: "codex" }], retries: 2 },
    from: "project" as const,
  };
  assert.deepEqual(FallbackViewSchema.parse(view), view);
  assertFailAt(FallbackViewSchema, { ...view, from: "default" }, ["from"], "invalid_value");
});

test("ReliabilitySettingsSchema: умолчания, границы чисел и overrides", () => {
  assert.deepEqual(ReliabilitySettingsSchema.parse({}), DEFAULT_RELIABILITY_SETTINGS);
  assert.deepEqual(DEFAULT_RELIABILITY_SETTINGS, {
    window: 20,
    min_runs: 5,
    max_failure_share: 0.25,
    overrides: {},
  });

  // Границы window (5..100), min_runs (1..50), max_failure_share (0..1)
  assert.ok(ReliabilitySettingsSchema.safeParse({ window: 5, min_runs: 1, max_failure_share: 0, overrides: {} }).success);
  assert.ok(ReliabilitySettingsSchema.safeParse({ window: 100, min_runs: 50, max_failure_share: 1, overrides: {} }).success);

  assertFailAt(ReliabilitySettingsSchema, { window: 4 }, ["window"], "too_small");
  assertFailAt(ReliabilitySettingsSchema, { window: 101 }, ["window"], "too_big");
  assertFailAt(ReliabilitySettingsSchema, { window: 10.5 }, ["window"], "invalid_type");
  assertFailAt(ReliabilitySettingsSchema, { min_runs: 0 }, ["min_runs"], "too_small");
  assertFailAt(ReliabilitySettingsSchema, { min_runs: 51 }, ["min_runs"], "too_big");
  assertFailAt(ReliabilitySettingsSchema, { max_failure_share: -0.01 }, ["max_failure_share"], "too_small");
  assertFailAt(ReliabilitySettingsSchema, { max_failure_share: 1.01 }, ["max_failure_share"], "too_big");

  // overrides: допустимые значения и ключи, граница 140 символов и 50 ключей
  assert.equal(ReliabilityOverrideSchema.parse("reliable"), "reliable");
  assert.equal(ReliabilityOverrideSchema.parse("unreliable"), "unreliable");
  const maxKey = `claude/${"x".repeat(RELIABILITY_KEY_MAX - "claude/".length)}`;
  assert.equal(maxKey.length, RELIABILITY_KEY_MAX);
  assert.equal(ReliabilityKeySchema.parse(maxKey), maxKey);
  assert.equal(ReliabilityKeySchema.parse("codex/"), "codex/");

  const fiftyOverrides = Object.fromEntries(
    Array.from({ length: RELIABILITY_OVERRIDES_MAX }, (_, i) => [`claude/m-${i}`, i % 2 === 0 ? "reliable" : "unreliable"]),
  );
  assert.equal(Object.keys(ReliabilitySettingsSchema.parse({ overrides: fiftyOverrides }).overrides).length, 50);

  // overrides: неверное значение, неверный формат ключа, длина > 140, 51 ключ — отказ
  assertFailAt(
    ReliabilitySettingsSchema,
    { overrides: { "claude/sonnet": "maybe" } },
    ["overrides", "claude/sonnet"],
    "invalid_value",
  );
  // Причина отказа ключа — на самой схеме ключа; в record zod 4 оборачивает её в invalid_key
  const tooLongKey = `claude/${"x".repeat(RELIABILITY_KEY_MAX - "claude/".length + 1)}`;
  for (const badKey of ["claude", "Claude/sonnet", "/sonnet"]) {
    assertFailAt(ReliabilityKeySchema, badKey, [], "invalid_format");
    assertFailAt(ReliabilitySettingsSchema, { overrides: { [badKey]: "reliable" } }, ["overrides", badKey], "invalid_key");
  }
  assertFailAt(ReliabilityKeySchema, tooLongKey, [], "too_big");
  assertFailAt(
    ReliabilitySettingsSchema,
    { overrides: { [tooLongKey]: "unreliable" } },
    ["overrides", tooLongKey],
    "invalid_key",
  );
  const fiftyOneOverrides = { ...fiftyOverrides, "codex/extra": "unreliable" };
  assertFailAt(ReliabilitySettingsSchema, { overrides: fiftyOneOverrides }, ["overrides"], "custom");
});

test("FailureKindSchema и EngineReliabilitySchema", () => {
  assert.deepEqual(FAILURE_KINDS, ["start", "quit", "stuck", "max_turns", "network"]);
  for (const kind of FAILURE_KINDS) assert.equal(FailureKindSchema.parse(kind), kind);
  assertFailAt(FailureKindSchema, "limit", [], "invalid_value");

  for (const source of ["auto", "override", "too_few"] as const) {
    assert.equal(ReliabilitySourceSchema.parse(source), source);
  }
  assertFailAt(ReliabilitySourceSchema, "manual", [], "invalid_value");

  const base = {
    engine: "antigravity",
    model: "gemini-4-neon-high",
    runs: 10,
    failures: 3,
    share: 0.3,
    streak: 2,
    kinds: { quit: 2, network: 1 },
    unreliable: true,
    source: "auto" as const,
  };
  assert.deepEqual(EngineReliabilitySchema.parse(base), base);

  // Пустая модель, пустые kinds, last_failure с task_id и без
  const withLast = {
    ...base,
    model: "",
    runs: 2,
    failures: 1,
    share: 0.5,
    streak: 1,
    kinds: {},
    unreliable: false,
    source: "too_few" as const,
    last_failure: {
      time: "2026-12-02 01:30:00",
      kind: "quit" as const,
      task_id: "SPR-52-SERVER-FALLBACK_SCHEMA",
      text: "вышел без закрытия задачи",
    },
  };
  assert.deepEqual(EngineReliabilitySchema.parse(withLast), withLast);
  assert.ok(
    LastFailureSchema.safeParse({ time: "2026-12-02 01:30:00", kind: "start", text: "ENOENT" }).success,
  );

  // Ошибки полей EngineReliabilitySchema и last_failure
  assertFailAt(EngineReliabilitySchema, { ...base, share: 1.1 }, ["share"], "too_big");
  assertFailAt(EngineReliabilitySchema, { ...base, runs: -1 }, ["runs"], "too_small");
  assertFailAt(EngineReliabilitySchema, { ...base, kinds: { limit: 1 } }, ["kinds"], "unrecognized_keys");
  assertFailAt(EngineReliabilitySchema, { ...base, kinds: { quit: -1 } }, ["kinds", "quit"], "too_small");
  assertFailAt(
    EngineReliabilitySchema,
    { ...base, last_failure: { time: "2026-12-02 01:30", kind: "stuck", text: "loop" } },
    ["last_failure", "time"],
    "invalid_format",
  );
  assertFailAt(
    EngineReliabilitySchema,
    { ...base, last_failure: { time: "2026-12-02 01:30:00", kind: "max_turns", task_id: "", text: "turns" } },
    ["last_failure", "task_id"],
    "too_small",
  );
  assertFailAt(
    EngineReliabilitySchema,
    { ...base, last_failure: { time: "2026-12-02 01:30:00", kind: "network", text: "x".repeat(501) } },
    ["last_failure", "text"],
    "too_big",
  );
});

test("FailRuleSettingsSchema: поля, границы и умолчания правила сбоев", () => {
  assert.deepEqual(DEFAULT_FAIL_RULE, { enabled: true, days: 7, min_runs: 20, max_failure_share: 0.2 });
  assert.equal(FAIL_RULE_PROBE_HOURS, 24);

  assert.deepEqual(FailRuleSettingsSchema.parse(DEFAULT_FAIL_RULE), DEFAULT_FAIL_RULE);
  assert.ok(FailRuleSettingsSchema.safeParse({ enabled: false, days: 1, min_runs: 1, max_failure_share: 0 }).success);
  assert.ok(FailRuleSettingsSchema.safeParse({ enabled: true, days: 30, min_runs: 500, max_failure_share: 1 }).success);

  assertFailAt(FailRuleSettingsSchema, { ...DEFAULT_FAIL_RULE, days: 0 }, ["days"], "too_small");
  assertFailAt(FailRuleSettingsSchema, { ...DEFAULT_FAIL_RULE, days: 31 }, ["days"], "too_big");
  assertFailAt(FailRuleSettingsSchema, { ...DEFAULT_FAIL_RULE, days: 2.5 }, ["days"], "invalid_type");
  assertFailAt(FailRuleSettingsSchema, { ...DEFAULT_FAIL_RULE, min_runs: 0 }, ["min_runs"], "too_small");
  assertFailAt(FailRuleSettingsSchema, { ...DEFAULT_FAIL_RULE, min_runs: 501 }, ["min_runs"], "too_big");
  assertFailAt(FailRuleSettingsSchema, { ...DEFAULT_FAIL_RULE, max_failure_share: 1.5 }, ["max_failure_share"], "too_big");
  assertFailAt(FailRuleSettingsSchema, { ...DEFAULT_FAIL_RULE, max_failure_share: -0.1 }, ["max_failure_share"], "too_small");
  assertFailAt(FailRuleSettingsSchema, { ...DEFAULT_FAIL_RULE, enabled: "yes" }, ["enabled"], "invalid_type");
});

test("failRuleOf: без fail_rule — умолчания, с fail_rule — сохранённое", () => {
  const withoutRule = ReliabilitySettingsSchema.parse({});
  assert.equal("fail_rule" in withoutRule, false);
  assert.deepEqual(failRuleOf(withoutRule), { enabled: true, days: 7, min_runs: 20, max_failure_share: 0.2 });
  assert.deepEqual(failRuleOf(DEFAULT_RELIABILITY_SETTINGS), DEFAULT_FAIL_RULE);

  // Возвращается копия: правка результата не меняет умолчания
  const copy = failRuleOf(withoutRule);
  copy.days = 30;
  assert.equal(DEFAULT_FAIL_RULE.days, 7);

  const saved = { enabled: false, days: 14, min_runs: 33, max_failure_share: 0.35 };
  const withRule = ReliabilitySettingsSchema.parse({ fail_rule: saved });
  assert.deepEqual(failRuleOf(withRule), saved);

  assertFailAt(ReliabilitySettingsSchema, { fail_rule: { ...saved, days: 31 } }, ["fail_rule", "days"], "too_big");
});

test("ReliabilitySettingsSchema: старые настройки без fail_rule разбираются как раньше", () => {
  const old = { window: 30, min_runs: 6, max_failure_share: 0.3, overrides: { "claude/": "reliable" } };
  assert.deepEqual(ReliabilitySettingsSchema.parse(old), old);
});

test("EngineReliabilitySchema: сводка с rule и без него", () => {
  const base = {
    engine: "claude",
    model: "claude-opus-5-5",
    runs: 25,
    failures: 2,
    share: 0.08,
    streak: 0,
    kinds: {},
    unreliable: false,
    source: "auto",
  };
  assert.deepEqual(EngineReliabilitySchema.parse(base), base);

  const rule = { days: 7, runs: 25, failures: 2, share: 0.08, off: false, probe_due: false };
  assert.deepEqual(EngineReliabilitySchema.parse({ ...base, rule }), { ...base, rule });

  assertFailAt(EngineReliabilitySchema, { ...base, rule: { ...rule, share: 1.5 } }, ["rule", "share"], "too_big");
  assertFailAt(EngineReliabilitySchema, { ...base, rule: { ...rule, runs: -1 } }, ["rule", "runs"], "too_small");
  assertFailAt(EngineReliabilitySchema, { ...base, rule: { ...rule, off: "no" } }, ["rule", "off"], "invalid_type");
});
