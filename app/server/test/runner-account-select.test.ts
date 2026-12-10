import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Agent } from "@sheberhana/shared";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import { setLimitHit } from "../src/db/quota.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { setPlanThreshold } from "../src/quota/plan-usage.ts";
import { configurePlanUsage, refreshPlanUsage } from "../src/quota/plan-cache.ts";
import type { PlanAccountSource } from "../src/quota/plan-cache.ts";
import { accountPlanSources } from "../src/main.ts";
import { engineHit, enginePlanPct, runAccountId, selectAccount } from "../src/runner/account-select.ts";
import { pickAgent, pickCandidates } from "../src/runner/pick-agent.ts";
import { withAccount } from "../src/runner/worker-claim.ts";

// Выбор свободного аккаунта до откладывания задачи (SPR-81): настоящие claude/codex не вызываются, источники — тексты /usage.

const week = (pct: number) => `Current week (all models): ${pct}% used · resets Dec 30, 2099 at 5pm (UTC)`;
const fable = (pct: number) => `Current week (Fable): ${pct}% used · resets Dec 30, 2099 at 5pm (UTC)`;
const src = (id: string, text: string): PlanAccountSource => ({ engine: "claude", account_id: id, label: id, claude: async () => text });

async function setup(a: string, accounts: PlanAccountSource[]) {
  configurePlanUsage({ claude: async () => a, accounts: () => accounts });
  await refreshPlanUsage();
  return openDb(":memory:");
}
const hit = (account_id: string | undefined, until = nowSecond(new Date(Date.now() + 5 * 3_600_000))) => ({
  engine: "claude",
  ...(account_id ? { account_id } : {}),
  text: "лимит",
  time: nowSecond(new Date(Date.now() - 3_600_000)),
  until,
  until_known: true,
  project_id: 1,
  task_id: null,
  run_id: null,
  agent: "a",
});

test("A=90% на пороге 90%, B=20%: берётся B, движок и модель те же, env и порядок не тронуты", async (t) => {
  t.after(() => configurePlanUsage({}));
  const db = await setup(week(90), [src("b", week(20))]);
  const env = JSON.stringify(process.env);
  const s = selectAccount(db, "claude", { model: "sonnet", threshold: 90 });
  assert.deepEqual(s, { kind: "picked", account_id: "b", pct: 20 });
  assert.equal(runAccountId(db, "claude", "sonnet"), "b", "порог по умолчанию 90 — тот же результат");
  assert.equal(engineHit(db, "claude"), undefined, "движок не отложен: есть свободный аккаунт");
  assert.equal(JSON.stringify(process.env), env, "общий process.env не менялся");
  assert.deepEqual(withAccount(db, { engine: "claude", model: "sonnet", maxTurns: 80 }), { engine: "claude", model: "sonnet", maxTurns: 80, accountId: "b" });
});

test("равенство порогу — недоступен, ниже порога — default первым", async (t) => {
  t.after(() => configurePlanUsage({}));
  const db = await setup(week(89.9), [src("b", week(0))]);
  assert.equal((selectAccount(db, "claude", { threshold: 90 }) as { account_id: string }).account_id, "default");
  assert.equal((selectAccount(db, "claude", { threshold: 89.9 }) as { account_id: string }).account_id, "b");
});

test("модельное окно: Fable у A на пороге — для fable берётся B, для sonnet остаётся default", async (t) => {
  t.after(() => configurePlanUsage({}));
  const db = await setup(`${week(10)}\n${fable(95)}`, [src("b", `${week(10)}\n${fable(5)}`)]);
  assert.equal((selectAccount(db, "claude", { model: "fable-5", threshold: 90 }) as { account_id: string }).account_id, "b");
  assert.equal((selectAccount(db, "claude", { model: "sonnet", threshold: 90 }) as { account_id: string }).account_id, "default");
  assert.equal((selectAccount(db, "claude", { threshold: 90 }) as { account_id: string }).account_id, "default", "без модели окна модели не считаются");
});

test("только default (аккаунтов нет): выбор как раньше", async (t) => {
  t.after(() => configurePlanUsage({}));
  const db = await setup(week(50), []);
  assert.deepEqual(selectAccount(db, "claude", { threshold: 90 }), { kind: "picked", account_id: "default", pct: 50 });
  assert.equal(runAccountId(db, "claude"), undefined);
  assert.equal(selectAccount(db, "qwen", { threshold: 90 }).kind, "picked", "движок без аккаунтов и данных — default");
});

test("отказ A до сброса — B; после сброса отказ не действует; отказ default без конфигурации блокирует движок как раньше", async (t) => {
  t.after(() => configurePlanUsage({}));
  const db = await setup(week(10), [src("b", week(10))]);
  setLimitHit(db, hit(undefined));
  assert.equal((selectAccount(db, "claude", { threshold: 90 }) as { account_id: string }).account_id, "b");
  assert.equal(engineHit(db, "claude"), undefined);
  // отказ с прошедшим сбросом не действует
  const db2 = openDb(":memory:");
  setLimitHit(db2, hit(undefined, nowSecond(new Date(Date.now() - 60_000))));
  assert.equal((selectAccount(db2, "claude", { threshold: 90 }) as { account_id: string }).account_id, "default");
  // без аккаунтов отказ default — отказ движка, прежняя причина
  configurePlanUsage({ claude: async () => week(10) });
  await refreshPlanUsage();
  const db3 = openDb(":memory:");
  setLimitHit(db3, hit(undefined));
  assert.equal(engineHit(db3, "claude")?.text, "лимит");
  // qwen без аккаунтов: отказ движка видно
  setLimitHit(db3, { ...hit(undefined), engine: "qwen" });
  assert.ok(engineHit(db3, "qwen"));
});

test("отключённый аккаунт не выбирается; ошибка входа — недоступность", async (t) => {
  t.after(() => configurePlanUsage({}));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-acc-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(home, "accounts.json"),
    JSON.stringify([
      { engine: "claude", id: "off", label: "Выкл", enabled: false },
      { engine: "claude", id: "on", label: "Вкл", enabled: true },
    ]),
  );
  const srcs = accountPlanSources(home, home);
  assert.deepEqual(srcs.map((s) => s.account_id), ["on"]);
  const db = await setup(week(95), [src("off", week(0)), src("on", week(30))].filter((s) => s.account_id === "on"));
  assert.equal((selectAccount(db, "claude", { threshold: 90 }) as { account_id: string }).account_id, "on");
  // вход B слетел (отказ kind=auth, сводка не видит вход позже): аккаунт недоступен
  setLimitHit(db, { ...hit("on"), kind: "auth" });
  assert.equal(selectAccount(db, "claude", { threshold: 90 }).kind, "all_unavailable");
});

test("все исчерпаны: прежняя причина (отказ с ближайшим сбросом), без бесконечного выбора; tried пропускает", async (t) => {
  t.after(() => configurePlanUsage({}));
  const db = await setup(week(99), [src("b", week(97))]);
  assert.equal(engineHit(db, "claude"), undefined, "только процент выше порога, отказа нет — как раньше (не отложен)");
  assert.equal(enginePlanPct(db, "claude"), 97, "для выбора агента — наименьший процент");
  const near = nowSecond(new Date(Date.now() + 3_600_000));
  setLimitHit(db, hit(undefined, nowSecond(new Date(Date.now() + 9 * 3_600_000))));
  setLimitHit(db, hit("b", near));
  const s = selectAccount(db, "claude", { threshold: 90 });
  assert.equal(s.kind, "all_unavailable");
  assert.equal(engineHit(db, "claude")?.until, near);
  // испробованные в обходе пропускаются, обход заканчивается
  const db2 = await setup(week(10), [src("b", week(10))]);
  assert.equal((selectAccount(db2, "claude", { tried: new Set(["default"]) }) as { account_id: string }).account_id, "b");
  assert.equal(selectAccount(db2, "claude", { tried: new Set(["default", "b"]) }).kind, "all_unavailable");
});

function agent(db: ReturnType<typeof openDb>, name: string, engine: string, model: string): Agent {
  return insertAgent(db, { name, role: "worker", engine, model, role_id: getRoleByKey(db, "backend")!.id, allowed_commands: [] });
}

test("кандидат агента: один на агента, свободный аккаунт B снимает порог A; закреплённый движок и модель сохраняются", async (t) => {
  t.after(() => configurePlanUsage({}));
  const db = await setup(week(95), [src("b", week(20))]);
  setPlanThreshold(db, 90);
  agent(db, "c1", "claude", "sonnet");
  agent(db, "q", "qwen", "q");
  const cands = pickCandidates(db, () => true, (e, m) => engineHit(db, e, m)?.until, () => 0, (e, m) => enginePlanPct(db, e, m), (e, m) => runAccountId(db, e, m));
  assert.equal(cands.filter((c) => c.agent.engine === "claude").length, 1, "кандидата не размножаем по аккаунтам");
  const c = cands.find((x) => x.agent.engine === "claude")!;
  assert.equal(c.plan_pct, 20);
  assert.equal(c.account_id, "b");
  const input = { kind: "worker" as const, project: { agent_pick: "rotate" as const }, agents: cands, ruled: { engine: "claude", model: "sonnet", level: "normal" as const, base: "normal" as const }, history: [], plan_threshold: 90 };
  // закреплённый движок задачи
  const pinned = pickAgent({ ...input, task: { area: "SERVER", engine: "claude" } });
  assert.equal(pinned.agent?.agent.name, "c1");
  assert.equal(pinned.agent?.account_id, "b");
  // закреплённая модель
  assert.equal(pickAgent({ ...input, task: { area: "SERVER", model: "sonnet" } }).agent?.agent.name, "c1");
  // все аккаунты выше порога: агент пропущен, как прежде
  const db2 = await setup(week(95), [src("b", week(93))]);
  const none = pickCandidates(db2, () => true, undefined, undefined, (e, m) => enginePlanPct(db2, e, m), (e, m) => runAccountId(db2, e, m));
  agent(db2, "c2", "claude", "sonnet");
  const c2 = pickCandidates(db2, () => true, undefined, undefined, (e, m) => enginePlanPct(db2, e, m), (e, m) => runAccountId(db2, e, m));
  assert.equal(none.length, 0);
  assert.equal(c2[0]!.plan_pct, 93);
  assert.equal(c2[0]!.account_id, undefined);
  assert.equal(pickAgent({ ...input, agents: c2, task: { area: "SERVER" } }).agent, null);
});
