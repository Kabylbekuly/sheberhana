import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_FALLBACK,
  DEFAULT_RELIABILITY_SETTINGS,
  EMPTY_PROJECT_FALLBACK,
  FallbackViewSchema,
} from "@sheberhana/shared";
import type { FallbackChain, ProjectFallback, ReliabilitySettings } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getSetting, setSetting } from "../src/db/settings.ts";
import {
  effectiveFallback,
  getFallback,
  getProjectFallback,
  getReliabilitySettings,
  setFallback,
  setProjectFallback,
  setReliabilitySettings,
} from "../src/db/fallback.ts";

test("общая запасная цепочка: умолчание, запись/чтение, отказ на неверном, порча → умолчание", () => {
  const db = openDb(":memory:");
  try {
    assert.deepEqual(getFallback(db), DEFAULT_FALLBACK);

    // Мутация результата по умолчанию не портит последующие чтения
    const first = getFallback(db);
    first.links.push({ engine: "claude" });
    assert.deepEqual(getFallback(db), DEFAULT_FALLBACK);

    const chain: FallbackChain = {
      links: [
        { engine: "claude", model: " claude-sonnet-5-5 " },
        { engine: "codex" },
        { engine: "antigravity", model: "gemini-4-neon-high" },
      ],
      retries: 2,
    };
    setFallback(db, chain);
    assert.ok(getSetting(db, "fallback") !== undefined, "хранится под ключом fallback");
    assert.deepEqual(getFallback(db), {
      links: [
        { engine: "claude", model: "claude-sonnet-5-5" },
        { engine: "codex" },
        { engine: "antigravity", model: "gemini-4-neon-high" },
      ],
      retries: 2,
    });

    // Неверные данные отклоняются и не затирают сохранённое значение
    assert.throws(() => setFallback(db, { links: [], retries: 0 }));
    assert.throws(() =>
      setFallback(db, { links: [{ engine: "claude" }, { engine: "claude" }], retries: 1 }),
    );
    assert.equal(getFallback(db).retries, 2);

    // Битый JSON, не схема, удалённая строка → умолчание
    setSetting(db, "fallback", "{не json");
    assert.deepEqual(getFallback(db), DEFAULT_FALLBACK);
    setSetting(db, "fallback", '{"links":[],"retries":4}');
    assert.deepEqual(getFallback(db), DEFAULT_FALLBACK);
    setSetting(db, "fallback", '{"links":[{"engine":"claude"},{"engine":"claude"}],"retries":1}');
    assert.deepEqual(getFallback(db), DEFAULT_FALLBACK);
    setSetting(db, "fallback", "null");
    assert.deepEqual(getFallback(db), DEFAULT_FALLBACK);
    db.prepare("DELETE FROM settings WHERE key = 'fallback'").run();
    assert.deepEqual(getFallback(db), DEFAULT_FALLBACK);
  } finally {
    db.close();
  }
});

test("цепочка проекта: запись/чтение, изоляция двух проектов, порча → пусто", () => {
  const db = openDb(":memory:");
  try {
    assert.deepEqual(getProjectFallback(db, 1), EMPTY_PROJECT_FALLBACK);
    assert.deepEqual(getProjectFallback(db, 2), EMPTY_PROJECT_FALLBACK);

    const p1: ProjectFallback = { links: [{ engine: "codex", model: "gpt-5" }], retries: 3 };
    const p2: ProjectFallback = { links: null, retries: 2 };
    setProjectFallback(db, 1, p1);
    setProjectFallback(db, 2, p2);

    assert.ok(getSetting(db, "fallback.project.1") !== undefined);
    assert.ok(getSetting(db, "fallback.project.2") !== undefined);
    assert.deepEqual(getProjectFallback(db, 1), p1);
    assert.deepEqual(getProjectFallback(db, 2), p2);
    assert.deepEqual(getProjectFallback(db, 3), EMPTY_PROJECT_FALLBACK);

    assert.throws(() => setProjectFallback(db, 1, { links: null, retries: 5 }));
    assert.deepEqual(getProjectFallback(db, 1), p1, "неверное не записано");

    setSetting(db, "fallback.project.1", "[[");
    assert.deepEqual(getProjectFallback(db, 1), EMPTY_PROJECT_FALLBACK);
    setSetting(db, "fallback.project.1", '{"links":123,"retries":null}');
    assert.deepEqual(getProjectFallback(db, 1), EMPTY_PROJECT_FALLBACK);
    // Порча проекта 1 не затронула проект 2
    assert.deepEqual(getProjectFallback(db, 2), p2);
  } finally {
    db.close();
  }
});

test("effectiveFallback: раздельное наследование links и retries, источник и неизменность входов", () => {
  const global: FallbackChain = {
    links: [{ engine: "claude", model: "sonnet" }, { engine: "codex" }],
    retries: 2,
  };

  // Всё наследуется от общих настроек
  const inherited = effectiveFallback(global, EMPTY_PROJECT_FALLBACK);
  assert.deepEqual(inherited, { chain: global, from: "global" });

  // Проект задал только links — retries берутся из общих
  const onlyLinks = effectiveFallback(global, { links: [{ engine: "antigravity" }], retries: null });
  assert.deepEqual(onlyLinks, {
    chain: { links: [{ engine: "antigravity" }], retries: 2 },
    from: "project",
  });

  // Проект явно задал пустой массив links — это переопределение (не наследование)
  const emptyLinks = effectiveFallback(global, { links: [], retries: null });
  assert.deepEqual(emptyLinks, {
    chain: { links: [], retries: 2 },
    from: "project",
  });

  // Проект задал только retries — links берутся из общих
  const onlyRetries = effectiveFallback(global, { links: null, retries: 3 });
  assert.deepEqual(onlyRetries, {
    chain: { links: global.links, retries: 3 },
    from: "project",
  });

  // Проект задал оба поля
  const projBoth: ProjectFallback = { links: [{ engine: "codex" }], retries: 1 };
  const both = effectiveFallback(global, projBoth);
  assert.deepEqual(both, {
    chain: { links: [{ engine: "codex" }], retries: 1 },
    from: "project",
  });

  // Результат проходит FallbackViewSchema
  assert.ok(
    FallbackViewSchema.safeParse({
      project: projBoth,
      global,
      effective: both.chain,
      from: both.from,
    }).success,
  );

  // Мутация результата не меняет входные данные
  const gCopy = structuredClone(global);
  const pCopy = structuredClone(projBoth);
  inherited.chain.links[0]!.engine = "mutated";
  both.chain.links.push({ engine: "claude" });
  assert.deepEqual(global, gCopy);
  assert.deepEqual(projBoth, pCopy);
});

test("настройки надёжности движков: умолчание, запись/чтение, отказ, порча → умолчание", () => {
  const db = openDb(":memory:");
  try {
    assert.deepEqual(getReliabilitySettings(db), DEFAULT_RELIABILITY_SETTINGS);

    // Мутация возвращённого умолчания не портит последующие вызовы
    const def = getReliabilitySettings(db);
    def.overrides["claude/sonnet"] = "unreliable";
    assert.deepEqual(getReliabilitySettings(db), DEFAULT_RELIABILITY_SETTINGS);

    const custom: ReliabilitySettings = {
      window: 30,
      min_runs: 8,
      max_failure_share: 0.35,
      overrides: {
        "antigravity/gemini-4-neon-high": "unreliable",
        "claude/": "reliable",
      },
    };
    setReliabilitySettings(db, custom);
    assert.ok(getSetting(db, "engine_reliability") !== undefined, "хранится под ключом engine_reliability");
    assert.deepEqual(getReliabilitySettings(db), custom);

    // Частичный ввод заполняет умолчания
    setReliabilitySettings(db, { window: 15 });
    assert.deepEqual(getReliabilitySettings(db), { ...DEFAULT_RELIABILITY_SETTINGS, window: 15 });

    // Неверные значения отклоняются без перезаписи
    assert.throws(() => setReliabilitySettings(db, { window: 3 }));
    assert.throws(() => setReliabilitySettings(db, { overrides: { "claude/m": "bad" as "reliable" } }));
    assert.equal(getReliabilitySettings(db).window, 15);

    // Битый JSON, не схема, удалённая строка → умолчание
    setSetting(db, "engine_reliability", "{broken");
    assert.deepEqual(getReliabilitySettings(db), DEFAULT_RELIABILITY_SETTINGS);
    setSetting(db, "engine_reliability", '{"window":1}');
    assert.deepEqual(getReliabilitySettings(db), DEFAULT_RELIABILITY_SETTINGS);
    setSetting(db, "engine_reliability", '{"overrides":{"claude/m":"unknown"}}');
    assert.deepEqual(getReliabilitySettings(db), DEFAULT_RELIABILITY_SETTINGS);
    setSetting(db, "engine_reliability", "[]");
    assert.deepEqual(getReliabilitySettings(db), DEFAULT_RELIABILITY_SETTINGS);
    db.prepare("DELETE FROM settings WHERE key = 'engine_reliability'").run();
    assert.deepEqual(getReliabilitySettings(db), DEFAULT_RELIABILITY_SETTINGS);
  } finally {
    db.close();
  }
});
