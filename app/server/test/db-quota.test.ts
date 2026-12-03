import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, DEFAULT_ENGINE_LIMIT } from "@sheberhana/shared";
import type { EngineLimitHit, EngineLimits } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { setSetting } from "../src/db/settings.ts";
import {
  activeLimitHits,
  buildQuota,
  engineLimit,
  engineRunStarts,
  engineSpentSince,
  getEngineLimits,
  getLimitHit,
  listLimitHits,
  setEngineLimits,
  setLimitHit,
} from "../src/db/quota.ts";
import { parseSecond } from "../src/quota/compute.ts";

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "alpha", path: "/tmp/alpha", check: "npm test" }), "2026-11-25 09:00").id;
  /** Запуск движка; usage === null — движок упал, строки usage нет. */
  const run = (
    engine: string,
    started: string,
    usage: { input?: number; output?: number; cache_read?: number; cache_write?: number; cost_usd?: number } | null,
    taskId: string | null = "T-1",
  ): void => {
    const r = insertRun(db, {
      project_id: pid, task_id: taskId, agent: taskId ? "dev-1" : "lead", role: taskId ? "worker" : "lead", engine, started,
    });
    finishRun(db, r.id, { finished: started, status: "done", exit_code: 0, seconds: 1 });
    if (usage) {
      insertUsage(db, {
        run_id: r.id, status: "ok", turns: 1, input: usage.input ?? 0, output: usage.output ?? 0,
        cache_read: usage.cache_read ?? 0, cache_write: usage.cache_write ?? 0, cost_usd: usage.cost_usd ?? 0, model: "m",
      });
    }
  };
  return { db, pid, run };
}

function hit(engine: string, time: string, until: string): EngineLimitHit {
  return { engine, text: "limit reached", time, until, until_known: true, project_id: 1, task_id: null, run_id: null, agent: "dev-1" };
}

const LIMITS: EngineLimits = {
  engines: {
    claude: { window_hours: 5, window_tokens: 1000, window_usd: 10, week_tokens: 10_000, week_usd: null, week_start: { weekday: 1, time: "09:00" } },
    aider: { ...DEFAULT_ENGINE_LIMIT },
    zed: { ...DEFAULT_ENGINE_LIMIT, window_hours: 3 },
  },
};

test("лимиты: нет строки, битый JSON, не схема — пусто; сохранённое читается обратно", () => {
  const { db } = setup();
  assert.deepEqual(getEngineLimits(db), { engines: {} });
  setSetting(db, "engine_limits", "{не json");
  assert.deepEqual(getEngineLimits(db), { engines: {} });
  setSetting(db, "engine_limits", JSON.stringify({ engines: { claude: { window_hours: 0 } } }));
  assert.deepEqual(getEngineLimits(db), { engines: {} });
  setEngineLimits(db, LIMITS);
  assert.deepEqual(getEngineLimits(db), LIMITS);
  assert.deepEqual(engineLimit(db, "claude"), LIMITS.engines.claude);
  assert.deepEqual(engineLimit(db, "antigravity"), DEFAULT_ENGINE_LIMIT);
  assert.throws(() => setEngineLimits(db, { engines: { claude: { ...DEFAULT_ENGINE_LIMIT, window_hours: 0 } } }));
});

test("отказы: один на движок, битые пропускаются, активные — по времени от новых", () => {
  const { db } = setup();
  assert.equal(getLimitHit(db, "claude"), undefined);
  setLimitHit(db, hit("claude", "2026-11-25 10:00:00", "2026-11-25 11:00:00"));
  setLimitHit(db, hit("claude", "2026-11-25 12:00:00", "2026-11-25 15:00:00"));
  setLimitHit(db, hit("codex", "2026-11-25 13:00:00", "2026-11-25 18:00:00"));
  setLimitHit(db, hit("antigravity", "2026-11-25 09:00:00", "2026-11-25 10:00:00"));
  setSetting(db, "engine_limit_hit.broken", "{битый");
  setSetting(db, "engine_limit_hitX", JSON.stringify(hit("x", "2026-11-25 14:00:00", "2026-11-25 20:00:00")));
  assert.equal(getLimitHit(db, "claude")?.time, "2026-11-25 12:00:00");
  assert.deepEqual(listLimitHits(db).map((h) => h.engine), ["codex", "claude", "antigravity"]);
  const now = parseSecond("2026-11-25 14:00:00");
  assert.deepEqual(activeLimitHits(db, now).map((h) => h.engine), ["codex", "claude"]);
  // until ровно равен now — уже не активен.
  assert.deepEqual(activeLimitHits(db, parseSecond("2026-11-25 15:00:00")).map((h) => h.engine), ["codex"]);
});

test("запуски и расход движка: только свой движок, планирование тоже, упавший без расхода", () => {
  const { db, run } = setup();
  run("claude", "2026-11-25 10:00:00", { input: 1, output: 2, cache_read: 3, cache_write: 4, cost_usd: 0.5 });
  run("claude", "2026-11-25 11:00:00", null);
  run("claude", "2026-11-25 12:00:00", { input: 100, cost_usd: 1 }, null);
  run("fake", "2026-11-25 10:30:00", { input: 5000, cost_usd: 50 });
  assert.deepEqual(engineRunStarts(db, "claude", "2026-11-25 10:30:00"), ["2026-11-25 11:00:00", "2026-11-25 12:00:00"]);
  assert.deepEqual(engineSpentSince(db, "claude", "2026-11-25 00:00:00"), { tokens: 110, cost_usd: 1.5 });
  assert.deepEqual(engineSpentSince(db, "claude", "2026-11-25 11:00:00"), { tokens: 100, cost_usd: 1 });
  assert.deepEqual(engineSpentSince(db, "antigravity", "2026-11-25 00:00:00"), { tokens: 0, cost_usd: 0 });
});

test("buildQuota на пустой базе — три движка без лимитов", () => {
  const { db } = setup();
  const q = buildQuota(db, parseSecond("2026-11-25 12:00:00"));
  assert.equal(q.now, "2026-11-25 12:00:00");
  assert.deepEqual(q.engines.map((e) => e.engine), ["claude", "codex", "antigravity"]);
  for (const e of q.engines) {
    assert.equal(e.configured, false);
    assert.equal(e.level, "none");
    assert.equal(e.hit, null);
    assert.equal(e.window_hours, DEFAULT_ENGINE_LIMIT.window_hours);
    assert.equal(e.window.since, null);
    assert.equal(e.window.spent_tokens, 0);
    assert.equal(e.week.since, "2026-11-23 00:00:00");
  }
});

test("buildQuota: окно и неделя по сумме четырёх полей токенов и cost_usd; чужой движок не считается", () => {
  const { db, run } = setup();
  setEngineLimits(db, LIMITS);
  run("claude", "2026-11-22 10:00:00", { input: 7000, cost_usd: 7 }); // прошлая неделя
  run("claude", "2026-11-24 10:00:00", { input: 1000, cost_usd: 1 }); // эта неделя, старое окно
  run("claude", "2026-11-25 10:00:00", { input: 100, output: 200, cache_read: 300, cache_write: 250, cost_usd: 2 });
  run("claude", "2026-11-25 11:00:00", null); // упал — окно не меняет, расхода нет
  run("claude", "2026-11-25 12:00:00", { input: 10, cost_usd: 0.5 }, null); // планирование
  run("fake", "2026-11-25 11:30:00", { input: 99_999, cost_usd: 99 });
  const q = buildQuota(db, parseSecond("2026-11-25 13:00:00"));
  assert.deepEqual(q.engines.map((e) => e.engine), ["claude", "codex", "antigravity", "aider", "zed"]);
  const c = q.engines[0]!;
  assert.equal(c.configured, true);
  assert.equal(c.window.since, "2026-11-25 10:00:00");
  assert.equal(c.window.resets_at, "2026-11-25 15:00:00");
  assert.equal(c.window.spent_tokens, 860);
  assert.equal(c.window.spent_usd, 2.5);
  assert.equal(c.window.left_tokens, 140);
  assert.equal(c.window.level, "warn");
  assert.equal(c.week.since, "2026-11-23 09:00:00");
  assert.equal(c.week.resets_at, "2026-11-30 09:00:00");
  assert.equal(c.week.spent_tokens, 1860);
  assert.equal(c.week.spent_usd, 3.5);
  assert.equal(c.week.left_usd, null);
  assert.equal(c.week.level, "ok");
  assert.equal(c.level, "warn");
  assert.equal(c.hit, null);
  const zed = q.engines[4]!;
  assert.equal(zed.configured, true);
  assert.equal(zed.window_hours, 3);
  assert.equal(zed.level, "none");

  // Окно кончилось — расход окна 0, окна нет.
  const later = buildQuota(db, parseSecond("2026-11-25 18:00:00")).engines[0]!;
  assert.equal(later.window.since, null);
  assert.equal(later.window.resets_at, null);
  assert.equal(later.window.spent_tokens, 0);
  assert.equal(later.window.level, "ok");
});

test("buildQuota: активный отказ — hit и level over; прошедший — hit null", () => {
  const { db } = setup();
  setLimitHit(db, hit("antigravity", "2026-11-25 11:00:00", "2026-11-25 16:00:00"));
  setLimitHit(db, hit("codex", "2026-11-25 08:00:00", "2026-11-25 09:00:00"));
  const q = buildQuota(db, parseSecond("2026-11-25 12:00:00"));
  const agy = q.engines.find((e) => e.engine === "antigravity")!;
  assert.equal(agy.hit?.until, "2026-11-25 16:00:00");
  assert.equal(agy.level, "over");
  const codex = q.engines.find((e) => e.engine === "codex")!;
  assert.equal(codex.hit, null);
  assert.equal(codex.level, "none");
});
