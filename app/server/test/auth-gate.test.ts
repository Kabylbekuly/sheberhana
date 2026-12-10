import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_ACCOUNT_ID } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getLimitHit, setLimitHit } from "../src/db/quota.ts";
import { applyAuthProbe } from "../src/quota/auth-gate.ts";
import { configurePlanUsage, onPlanRefreshed, refreshPlanUsage } from "../src/quota/plan-cache.ts";
import type { EngineAuth } from "../src/quota/plan-auth.ts";
import { buildPlanUsage } from "../src/quota/plan-usage.ts";
import { engineHit, selectAccount } from "../src/runner/account-select.ts";
import { nowSecond } from "../src/core/time.ts";

// Проверка входа → отказ kind auth до запуска; выбор агента пропускает движок; сводка показывает состояние.

const OUT: EngineAuth = { installed: true, signedIn: false, detail: "вход не выполнен" };
const IN: EngineAuth = { installed: true, signedIn: true };
const UNKNOWN: EngineAuth = { installed: true, signedIn: null, detail: "claude: не удалось проверить вход" };
const NO_CLI: EngineAuth = { installed: false, signedIn: false, detail: "CLI не установлен" };
const T0 = new Date("2026-12-10T10:00:00Z");

test("слёт входа: отказ kind auth; выбор агента пропускает движок (engineHit), остальные не затронуты", () => {
  const db = openDb(":memory:");
  const real = new Date();
  applyAuthProbe(db, "claude", DEFAULT_ACCOUNT_ID, OUT, real);
  const hit = getLimitHit(db, "claude");
  assert.equal(hit?.kind, "auth");
  assert.equal(hit?.until_known, false);
  assert.equal(hit?.text, "вход в подписку claude не выполнен");
  assert.equal(hit?.until, nowSecond(new Date(real.getTime() + 24 * 3600_000)));
  assert.equal(engineHit(db, "claude", undefined, real)?.kind, "auth");
  assert.equal(selectAccount(db, "claude", { now: real }).kind, "all_unavailable");
  assert.equal(engineHit(db, "codex", undefined, real), undefined);
});

test("нет CLI: отказ kind auth с причиной «CLI не установлен»", () => {
  const db = openDb(":memory:");
  applyAuthProbe(db, "qwen", DEFAULT_ACCOUNT_ID, NO_CLI, T0);
  assert.equal(getLimitHit(db, "qwen")?.kind, "auth");
  assert.equal(getLimitHit(db, "qwen")?.text, "CLI qwen не установлен");
  // installed=false при signedIn=null тоже отказ
  applyAuthProbe(db, "codex", DEFAULT_ACCOUNT_ID, { installed: false, signedIn: null }, T0);
  assert.equal(getLimitHit(db, "codex")?.kind, "auth");
});

test("вход вернулся: отказ kind auth снят; отказ по лимиту не снимается; свежий отказ запуска не снимается старой проверкой", () => {
  const db = openDb(":memory:");
  applyAuthProbe(db, "claude", DEFAULT_ACCOUNT_ID, OUT, T0);
  applyAuthProbe(db, "claude", DEFAULT_ACCOUNT_ID, IN, new Date(T0.getTime() + 60_000));
  assert.equal(getLimitHit(db, "claude"), undefined);

  const limit = { engine: "codex", text: "limit", time: nowSecond(T0), until: nowSecond(new Date(T0.getTime() + 24 * 3600_000)), until_known: true, project_id: 1, task_id: null, run_id: null, agent: "a" };
  setLimitHit(db, limit);
  applyAuthProbe(db, "codex", DEFAULT_ACCOUNT_ID, IN, new Date(T0.getTime() + 60_000));
  assert.equal(getLimitHit(db, "codex")?.text, "limit", "лимит остаётся");
  // и лимит не затирается слётом входа, пока действует
  applyAuthProbe(db, "codex", DEFAULT_ACCOUNT_ID, OUT, new Date(T0.getTime() + 60_000));
  assert.equal(getLimitHit(db, "codex")?.kind, undefined);

  // отказ запуска позже проверки
  setLimitHit(db, { ...limit, engine: "qwen", kind: "auth", time: nowSecond(new Date(T0.getTime() + 5 * 60_000)), until: nowSecond(new Date(T0.getTime() + 25 * 3600_000)) });
  applyAuthProbe(db, "qwen", DEFAULT_ACCOUNT_ID, IN, new Date(T0.getTime() + 60_000));
  assert.equal(getLimitHit(db, "qwen")?.kind, "auth");
});

test("сбой проверки (signedIn null): отказ не ставится и не снимается; повторный слёт не переписывает время", () => {
  const db = openDb(":memory:");
  applyAuthProbe(db, "claude", DEFAULT_ACCOUNT_ID, UNKNOWN, T0);
  assert.equal(getLimitHit(db, "claude"), undefined);
  applyAuthProbe(db, "claude", DEFAULT_ACCOUNT_ID, OUT, T0);
  const first = getLimitHit(db, "claude");
  applyAuthProbe(db, "claude", DEFAULT_ACCOUNT_ID, UNKNOWN, new Date(T0.getTime() + 60_000));
  assert.deepEqual(getLimitHit(db, "claude"), first);
  applyAuthProbe(db, "claude", DEFAULT_ACCOUNT_ID, OUT, new Date(T0.getTime() + 120_000));
  assert.deepEqual(getLimitHit(db, "claude"), first);
});

test("кэш: проверка входа идёт в fetchRaw всех четырёх движков, слушатель кладёт отказ в базу; сбой проверки — null", async () => {
  const db = openDb(":memory:");
  const asked: string[] = [];
  configurePlanUsage({
    auth: async (e) => {
      asked.push(e);
      if (e === "codex") throw new Error("boom TOKEN=secret");
      return e === "claude" ? OUT : e === "qwen" ? NO_CLI : IN;
    },
  });
  const stop = onPlanRefreshed((raw) => {
    for (const [e, r] of Object.entries(raw.auth ?? {})) applyAuthProbe(db, e, DEFAULT_ACCOUNT_ID, r, new Date(raw.at));
  });
  try {
    await refreshPlanUsage();
    assert.deepEqual([...asked].sort(), ["antigravity", "claude", "codex", "qwen"]);
    assert.equal(getLimitHit(db, "claude")?.kind, "auth");
    assert.equal(getLimitHit(db, "qwen")?.kind, "auth");
    assert.equal(getLimitHit(db, "codex"), undefined, "сбой проверки отказа не ставит");
    assert.equal(getLimitHit(db, "antigravity"), undefined);

    const providers = buildPlanUsage(db, new Date()).providers;
    const by = (e: string) => providers.find((p) => p.engine === e)!;
    for (const e of ["claude", "qwen"]) {
      assert.equal(by(e).status, "error");
      assert.deepEqual(by(e).windows.map((w) => w.id), ["auth_lost"]);
    }
    assert.match(by("claude").reason ?? "", /вход в подписку claude слетел/);
    assert.match(by("qwen").reason ?? "", /CLI qwen не установлен/);
    assert.equal(by("codex").windows.some((w) => w.id === "auth_lost"), false);
    assert.equal(by("antigravity").windows.some((w) => w.id === "auth_lost"), false);

    // секрета из текста ошибки нет ни в базе, ни в ответе
    const dump = JSON.stringify(db.prepare("SELECT key, value FROM settings").all()) + JSON.stringify(providers);
    assert.doesNotMatch(dump, /secret|TOKEN/);

    // вход вернулся: следующее обновление снимает отказ, сводка без auth_lost
    configurePlanUsage({ auth: async () => IN });
    await refreshPlanUsage();
    assert.equal(getLimitHit(db, "claude"), undefined);
    assert.equal(buildPlanUsage(db, new Date()).providers.some((p) => p.windows.some((w) => w.id === "auth_lost")), false);
  } finally {
    stop();
    configurePlanUsage({});
  }
});
