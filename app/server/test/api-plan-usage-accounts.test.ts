import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PlanUsageSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { hideMachine } from "../src/api/plan-usage.ts";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { getLimitHit, saveLimitSnapshots, setLimitHit } from "../src/db/quota.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { accountPlanSources } from "../src/main.ts";
import { execClaudeUsageFor } from "../src/quota/plan-claude.ts";
import { cachedPlanWindow, configurePlanUsage, refreshPlanUsage } from "../src/quota/plan-cache.ts";
import type { PlanAccountSource } from "../src/quota/plan-cache.ts";
import { buildPlanUsage, planPctFor } from "../src/quota/plan-usage.ts";

// Лимиты подписок по аккаунтам: у каждого своя строка, свои окна, ошибка и отказ. Настоящие claude/codex не вызываются.

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const week = (pct: number, reset: string) => `Current week (all models): ${pct}% used · resets ${reset} at 5pm (UTC)`;
const A = week(95, "Dec 30, 2099");
const B = week(20, "Dec 31, 2099");

function setup(opts: { a?: () => Promise<string>; b?: () => Promise<string>; extra?: PlanAccountSource[] } = {}) {
  const accounts: PlanAccountSource[] = [{ engine: "claude", account_id: "work", label: "Рабочий", claude: opts.b ?? (async () => B) }, ...(opts.extra ?? [])];
  configurePlanUsage({ claude: opts.a ?? (async () => A), accounts: () => accounts });
  return openDb(":memory:");
}
const row = (db: ReturnType<typeof openDb>, id: string | undefined) =>
  buildPlanUsage(db).providers.find((p) => p.engine === "claude" && p.account_id === id)!;
const hit = (account_id: string | undefined, over: Record<string, unknown> = {}) => ({
  engine: "claude",
  ...(account_id ? { account_id } : {}),
  text: "лимит",
  time: nowSecond(new Date(Date.now() - 3_600_000)),
  until: nowSecond(new Date(Date.now() + 5 * 3_600_000)),
  until_known: true,
  project_id: 1,
  task_id: null,
  run_id: null,
  agent: "a",
  ...over,
});

test("две строки одного движка: A=95%, B=20%, разные resets_at", async (t) => {
  t.after(() => configurePlanUsage({}));
  const db = setup();
  await refreshPlanUsage();
  const a = row(db, undefined);
  const b = row(db, "work");
  assert.equal(a.account_id, undefined, "default без account_id — прежний ответ");
  assert.equal(a.max_pct, 95);
  assert.equal(b.max_pct, 20);
  assert.equal(b.account_label, "Рабочий");
  assert.notEqual(a.windows[0]!.resets_at, b.windows[0]!.resets_at);
  // порядок: строки claude идут подряд, остальные движки на месте
  assert.deepEqual(buildPlanUsage(db).providers.map((p) => p.engine), ["claude", "claude", "codex", "qwen", "antigravity"]);
  // проценты не усредняются и берутся для запрошенного аккаунта
  assert.equal(planPctFor(db, "claude"), 95);
  assert.equal(planPctFor(db, "claude", undefined, new Date(), "work"), 20);
  assert.equal(planPctFor(db, "claude", undefined, new Date(), "нет"), undefined);
  assert.equal(cachedPlanWindow("claude", "seven_day", new Date(), "work")!.utilization, 0.2);
  assert.equal(cachedPlanWindow("claude", "seven_day")!.utilization, 0.95);
});

test("сбой источника одного аккаунта не трогает другой; ошибка без процента не превращается в 0", async (t) => {
  t.after(() => configurePlanUsage({}));
  const db = setup({ b: async () => Promise.reject(new Error("claude /usage: boom")) });
  await refreshPlanUsage();
  const b = row(db, "work");
  assert.equal(b.status, "error");
  assert.equal(b.max_pct, null);
  assert.match(b.reason ?? "", /boom/);
  assert.equal(planPctFor(db, "claude", undefined, new Date(), "work"), undefined);
  const a = row(db, undefined);
  assert.equal(a.status, "ok");
  assert.equal(a.max_pct, 95);
  assert.equal(a.reason, undefined);
});

test("потоковые снимки и отказ — только своей паре; восстановление A не снимает отказ B", async (t) => {
  t.after(() => configurePlanUsage({}));
  const db = setup({ a: async () => "Not logged in", b: async () => Promise.reject(new Error("нет токена")) });
  const now = new Date();
  const later = nowSecond(new Date(now.getTime() + 30 * 3_600_000));
  saveLimitSnapshots(db, "claude", null, [{ window: "seven_day", utilization: 0.4, resets_at: later }], nowSecond(new Date(now.getTime() - 7_200_000)), "work");
  await refreshPlanUsage();
  assert.equal(row(db, undefined).windows.length, 0, "снимок work не попал в default");
  // /usage work упал — цифры из потока work
  assert.equal(row(db, "work").max_pct, 40);

  setLimitHit(db, hit(undefined, { kind: "auth" }));
  setLimitHit(db, hit("work", { kind: "auth" }));
  // оба сбоя: оба отказа держатся
  assert.ok(row(db, undefined).windows.some((w) => w.id === "auth_lost"));
  assert.ok(row(db, "work").windows.some((w) => w.id === "auth_lost"));

  // A восстановился: свежий ответ без ошибки позже отказа
  configurePlanUsage({ claude: async () => A, accounts: () => [{ engine: "claude", account_id: "work", label: "Рабочий", claude: async () => Promise.reject(new Error("нет токена")) }] });
  await refreshPlanUsage();
  assert.equal(row(db, undefined).status, "ok");
  assert.equal(getLimitHit(db, "claude"), undefined, "отказ A снят");
  assert.ok(getLimitHit(db, "claude", "work"), "отказ B остался");
  assert.ok(row(db, "work").windows.some((w) => w.id === "auth_lost"));
});

test("новый отказ по лимиту A не делает B исчерпанным", async (t) => {
  t.after(() => configurePlanUsage({}));
  const db = setup({ a: async () => week(10, "Dec 30, 2099") });
  await refreshPlanUsage();
  setLimitHit(db, hit(undefined));
  const a = row(db, undefined);
  assert.ok(a.windows.some((w) => w.id === "limit_hit"));
  assert.equal(a.max_pct, 100);
  const b = row(db, "work");
  assert.ok(!b.windows.some((w) => w.id === "limit_hit"));
  assert.equal(b.max_pct, 20);
});

test("устаревшие окна одного аккаунта не считаются; другой остаётся", async (t) => {
  t.after(() => configurePlanUsage({}));
  const db = setup({ a: async () => week(90, "Jan 1, 2020") });
  await refreshPlanUsage();
  const a = row(db, undefined);
  assert.equal(a.windows.length, 0);
  assert.equal(a.max_pct, null);
  assert.equal(planPctFor(db, "claude"), undefined);
  assert.equal(row(db, "work").max_pct, 20);
});

test("параллельный refresh: каждый источник запускается один раз", async (t) => {
  t.after(() => configurePlanUsage({}));
  let a = 0;
  let b = 0;
  const db = setup({
    a: async () => (a++, A),
    b: async () => (b++, B),
  });
  await Promise.all([refreshPlanUsage(), refreshPlanUsage(), refreshPlanUsage()]);
  assert.deepEqual([a, b], [1, 1]);
  assert.equal(row(db, "work").max_pct, 20);
});

test("модельные окна и порог читаются для аккаунта; codex-аккаунт читает только свою папку", async (t) => {
  t.after(() => configurePlanUsage({}));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sh-acc-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const day = path.join(tmp, "work", "sessions", "2099", "01", "01");
  fs.mkdirSync(day, { recursive: true });
  const line = JSON.stringify({
    timestamp: "2026-12-09T07:00:00Z",
    type: "event_msg",
    payload: { type: "token_count", rate_limits: { primary: { used_percent: 33, window_minutes: 300, resets_at: 4_070_000_000 }, secondary: null } },
  });
  fs.writeFileSync(path.join(day, "rollout-x.jsonl"), `${line}\n`);
  const db = setup({
    b: async () => `${B}\nCurrent week (Fable): 70% used · resets Dec 31, 2099 at 5pm (UTC)`,
    extra: [{ engine: "codex", account_id: "work", label: "Codex 2", codexHomes: [path.join(tmp, "work")] }],
  });
  await refreshPlanUsage();
  assert.equal(planPctFor(db, "claude", "claude-fable-5-2", new Date(), "work"), 70);
  assert.equal(planPctFor(db, "claude", "claude-opus-5-5", new Date(), "work"), 20);
  const cx = buildPlanUsage(db).providers.filter((p) => p.engine === "codex");
  assert.equal(cx.length, 2);
  assert.equal(cx[0]!.max_pct, null, "default codex не читает папку work");
  assert.equal(cx[1]!.account_id, "work");
  assert.equal(cx[1]!.max_pct, 33);
});

test("API: владелец видит обе строки, телефон — без причин и тарифов; qwen и antigravity как раньше", async (t) => {
  t.after(() => configurePlanUsage({}));
  const db = setup({ b: async () => Promise.reject(new Error("/Users/secret/x: нет")) });
  const app = buildApp({ db, token: TOKEN, version: "t", engines: { fake: createFakeAdapter() } });
  t.after(() => app.close());
  const res = await app.inject({ method: "POST", url: "/api/plan-usage/refresh", headers: AUTH });
  assert.equal(res.statusCode, 200);
  const u = PlanUsageSchema.parse(res.json());
  assert.equal(u.providers.filter((p) => p.engine === "claude").length, 2);
  assert.match(u.providers.find((p) => p.account_id === "work")!.reason ?? "", /secret/);
  for (const e of ["qwen", "antigravity"]) assert.equal(u.providers.find((p) => p.engine === e)!.account_id, undefined);

  const hidden = hideMachine(u);
  const text = JSON.stringify(hidden);
  assert.ok(!text.includes("secret"));
  assert.ok(hidden.providers.every((p) => p.reason === undefined && p.plan === undefined && p.as_of === null));
  assert.equal(hidden.providers.find((p) => p.account_id === "work")!.account_label, "Рабочий");

  const get = await app.inject({ url: "/api/plan-usage", headers: AUTH });
  assert.equal(PlanUsageSchema.parse(get.json()).providers.length, 5);
});

test("без аккаунтов ответ прежний: одна строка на движок без account_id", async (t) => {
  t.after(() => configurePlanUsage({}));
  configurePlanUsage({ claude: async () => A });
  const db = openDb(":memory:");
  await refreshPlanUsage();
  const ps = buildPlanUsage(db).providers;
  assert.equal(ps.length, 4);
  assert.ok(ps.every((p) => p.account_id === undefined && p.account_label === undefined));
});

test("accountPlanSources: аккаунты из accounts.json, без default; Claude без токена отказывает, не берёт вход владельца", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sh-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.deepEqual(accountPlanSources(home, home), []);
  fs.writeFileSync(
    path.join(home, "accounts.json"),
    JSON.stringify([
      { engine: "claude", id: "work", label: "Рабочий Claude", enabled: true },
      { engine: "codex", id: "work", label: "Рабочий Codex", enabled: true },
      { engine: "codex", id: "off", label: "Выключен", enabled: false },
    ]),
  );
  const src = accountPlanSources(home, home);
  assert.deepEqual(src.map((s) => [s.engine, s.account_id, s.label]), [["claude", "work", "Рабочий Claude"], ["codex", "work", "Рабочий Codex"]]);
  assert.deepEqual(src[1]!.codexHomes, [path.join(home, "accounts", "codex", "work", "state")]);
  await assert.rejects(src[0]!.claude!(), /нет файла токена/);
  assert.ok(!fs.existsSync(path.join(home, "plan-usage")), "без токена команда не запускалась");
});

test("execClaudeUsageFor: окружение аккаунта — его токен и папка, чужие переменные входа вычищены, токен не течёт в ошибку", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sh-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, "accounts.json"), JSON.stringify([{ engine: "claude", id: "work", label: "W", enabled: true }]));
  const dir = path.join(home, "accounts", "claude", "work");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "claude-oauth-token"), "sk-secret-token\n", { mode: 0o600 });
  const bin = path.join(home, "fake-claude");
  fs.writeFileSync(bin, '#!/bin/sh\necho "tok=$CLAUDE_CODE_OAUTH_TOKEN dir=$CLAUDE_CONFIG_DIR key=$ANTHROPIC_API_KEY"\n', { mode: 0o700 });
  const ref = { engine: "claude", account_id: "work" };
  const out = await execClaudeUsageFor(home, ref, home, bin, { PATH: process.env.PATH, ANTHROPIC_API_KEY: "owner-key", CLAUDE_CODE_OAUTH_TOKEN: "owner-token" })();
  assert.equal(out.trim(), `tok=sk-secret-token dir=${path.join(dir, "state")} key=`);
  const failing = path.join(home, "bad-claude");
  fs.writeFileSync(failing, '#!/bin/sh\necho "bad $CLAUDE_CODE_OAUTH_TOKEN" >&2\nexit 1\n', { mode: 0o700 });
  await assert.rejects(execClaudeUsageFor(home, ref, home, failing, { PATH: process.env.PATH })(), (e: Error) => /bad \*\*\*/.test(e.message) && !e.message.includes("sk-secret"));
});
