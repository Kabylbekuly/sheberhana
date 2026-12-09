import { test } from "node:test";
import assert from "node:assert/strict";
import type { Agent, ModelTier, PlanWindow } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { pickAgent, pickCandidates, pickLine } from "../src/runner/pick-agent.ts";
import type { PickCandidate, PickInput } from "../src/runner/pick-agent.ts";
import { windowsForModel } from "../src/quota/plan-usage.ts";

// Лимит подписки провайдера в выборе агента: движку, чья подписка использована на порог и выше (по умолчанию 90%),
// новая задача не отдаётся, и журнал говорит почему. Нет данных — выбор как раньше.

function cand(id: number, engine: string, tier: ModelTier, plan?: number): PickCandidate {
  const agent: Agent = { id, name: `a${id}`, role: "worker", engine, model: `${engine}-m`, allowed_commands: [] };
  const c: PickCandidate = { agent, installed: true, role_key: "backend", role_title: "Бэкенд", tier };
  if (plan !== undefined) c.plan_pct = plan;
  return c;
}

function input(agents: PickCandidate[], threshold?: number): PickInput {
  return {
    kind: "worker",
    task: { area: "SERVER", complexity: "normal" },
    project: { agent_pick: "rotate" },
    agents,
    ruled: { engine: "claude", model: "sonnet", level: "normal", base: "normal" },
    history: [],
    ...(threshold !== undefined ? { plan_threshold: threshold } : {}),
  };
}

test("подписка claude на 93% — задачу берёт codex, в журнале причина", () => {
  const r = pickAgent(input([cand(1, "claude", "mid", 93), cand(2, "codex", "mid", 40)]));
  assert.equal(r.agent?.agent.id, 2);
  assert.match(pickLine(r), /claude \(claude-m\) — подписка использована на 93% \(порог 90%\), пропущен/);
});

test("порог — настройка: 95% пропускает 93%; ровно на пороге — уже пропуск", () => {
  assert.equal(pickAgent(input([cand(1, "claude", "mid", 93), cand(2, "codex", "mid", 40)], 95)).agent?.agent.id, 1);
  assert.equal(pickAgent(input([cand(1, "claude", "mid", 90), cand(2, "codex", "mid")])).agent?.agent.id, 2);
});

test("нет данных о подписке — как раньше; у всех выше порога — без агента с причиной", () => {
  assert.equal(pickAgent(input([cand(1, "claude", "mid"), cand(2, "codex", "mid")])).agent?.agent.id, 1);
  const r = pickAgent(input([cand(1, "claude", "mid", 99), cand(2, "codex", "mid", 96)]));
  assert.equal(r.agent, null);
  assert.match(r.reason, /подписка использована на 90% и больше/);
  assert.match(r.reason, /codex \(codex-m\) — подписка использована на 96%/);
});

test("pickCandidates: процент подписки спрашивается раз на движок и модель и попадает в кандидатов", () => {
  const db = openDb(":memory:");
  const role = getRoleByKey(db, "backend")!;
  insertAgent(db, { name: "c1", role: "worker", engine: "claude", model: "sonnet", role_id: role.id, allowed_commands: [] });
  insertAgent(db, { name: "c2", role: "worker", engine: "claude", model: "opus", role_id: role.id, allowed_commands: [] });
  insertAgent(db, { name: "q", role: "worker", engine: "qwen", model: "q", role_id: role.id, allowed_commands: [] });
  insertAgent(db, { name: "c3", role: "worker", engine: "claude", model: "opus", role_id: role.id, allowed_commands: [] });
  const asked: string[] = [];
  const all = pickCandidates(db, () => true, () => undefined, () => 0, (e, m) => {
    asked.push(`${e}/${m}`);
    return e === "claude" ? 92 : undefined;
  });
  assert.deepEqual(asked.sort(), ["claude/opus", "claude/sonnet", "qwen/q"]);
  assert.deepEqual(
    all.map((c) => [c.agent.name, c.plan_pct ?? null]),
    [
      ["c1", 92],
      ["c2", 92],
      ["q", null],
      ["c3", 92],
    ],
  );
});

test("лимит Fable держит только агентов на Fable; Opus и Sonnet смотрят на общий лимит", () => {
  const db = openDb(":memory:");
  const role = getRoleByKey(db, "backend")!;
  insertAgent(db, { name: "fable", role: "worker", engine: "claude", model: "claude-fable-5-2", role_id: role.id, allowed_commands: [] });
  insertAgent(db, { name: "opus", role: "worker", engine: "claude", model: "claude-opus-5-5", role_id: role.id, allowed_commands: [] });
  const windows: PlanWindow[] = [
    { id: "seven_day", minutes: 10080, used_pct: 60, resets_at: null, source: "cli" },
    { id: "seven_day:fable", minutes: 10080, used_pct: 100, resets_at: null, source: "cli" },
  ];
  const pct = (_e: string, m?: string) => Math.max(...windowsForModel(windows, m).map((w) => w.used_pct));
  const all = pickCandidates(db, () => true, () => undefined, () => 0, pct);
  assert.deepEqual(all.map((c) => [c.agent.name, c.plan_pct]), [["fable", 100], ["opus", 60]]);
  const r = pickAgent({ ...input(all), ruled: { engine: "claude", model: "claude-opus-5-5", level: "normal", base: "normal" } });
  assert.equal(r.agent?.agent.name, "opus");
  assert.match(pickLine(r), /claude \(claude-fable-5-2\) — подписка использована на 100%/);
});

test("windowsForModel: общие окна — всем, окно модели — только ей; без модели — только общие", () => {
  const w = (id: string): PlanWindow => ({ id, minutes: 10080, used_pct: 1, resets_at: null, source: "cli" });
  const all = [w("five_hour"), w("seven_day"), w("seven_day:fable")];
  assert.deepEqual(windowsForModel(all, "claude-fable-5-2").map((x) => x.id), ["five_hour", "seven_day", "seven_day:fable"]);
  assert.deepEqual(windowsForModel(all, "claude-opus-5-5").map((x) => x.id), ["five_hour", "seven_day"]);
  assert.deepEqual(windowsForModel(all, undefined).map((x) => x.id), ["five_hour", "seven_day"]);
  assert.deepEqual(windowsForModel(all, "FABLE").map((x) => x.id), ["five_hour", "seven_day", "seven_day:fable"]);
});
