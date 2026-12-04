import { test } from "node:test";
import assert from "node:assert/strict";
import type { Agent, Complexity, ModelTier } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import { engineLimitShare, saveLimitSnapshots } from "../src/db/quota.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { setSetting } from "../src/db/settings.ts";
import { holdEngine } from "../src/runner/capacity.ts";
import { engineLoadShare, pickAgent, pickCandidates } from "../src/runner/pick-agent.ts";
import type { PickCandidate, PickInput } from "../src/runner/pick-agent.ts";

// Чередование с учётом загрузки (SPR-67-SERVER-PICK_LOAD): сначала наименее загруженный движок (занятые сессии
// или доля лимита), затем по очереди — агент, дольше всех не бравший задачу этой сложности.

function cand(id: number, engine: string, tier: ModelTier, load?: number): PickCandidate {
  const agent: Agent = { id, name: `a${id}`, role: "worker", engine, model: `${engine}-m`, allowed_commands: [] };
  const c: PickCandidate = { agent, installed: true, role_key: "backend", role_title: "Бэкенд", tier };
  if (load !== undefined) c.load = load;
  return c;
}

function input(agents: PickCandidate[], history: PickInput["history"] = [], complexity: Complexity = "normal"): PickInput {
  return {
    kind: "worker",
    task: { area: "SERVER", complexity },
    project: { agent_pick: "rotate" },
    agents,
    ruled: { engine: "claude", model: "sonnet", level: complexity, base: complexity },
    history,
  };
}

const n = (agent_id: number): { agent_id: number; complexity: Complexity } => ({ agent_id, complexity: "normal" });

test("очередь: дольше всех не бравший задачу этой сложности — первым, не бравший ни разу — раньше всех", () => {
  const a = [cand(1, "claude", "mid"), cand(2, "qwen", "strong"), cand(3, "codex", "strong")];
  assert.equal(pickAgent(input(a)).agent?.agent.id, 1, "все равны — меньший id");
  assert.equal(pickAgent(input(a, [n(1)])).agent?.agent.id, 2);
  assert.equal(pickAgent(input(a, [n(1), n(2)])).agent?.agent.id, 3);
  // все брали: очередь по давности, а не по числу запусков — у первого два запуска, но он ждёт дольше всех
  assert.equal(pickAgent(input(a, [n(1), n(1), n(2), n(3)])).agent?.agent.id, 1);
  assert.equal(pickAgent(input(a, [n(2), n(1), n(3), n(1)])).agent?.agent.id, 2);
  // запуски другой сложности очередь не двигают
  assert.equal(pickAgent(input(a, [n(2), n(3), { agent_id: 1, complexity: "hard" }])).agent?.agent.id, 1);
});

test("загрузка движка главнее очереди; равная загрузка — снова очередь", () => {
  const free = cand(1, "claude", "mid", 0.5);
  const qwen = cand(2, "qwen", "strong", 1 / 3);
  assert.equal(pickAgent(input([free, qwen], [n(2)])).agent?.agent.id, 2, "qwen брал недавно, но он свободнее");
  // 2 из 6 и 1 из 3 — одна загрузка (сравнение по процентам, без хвостов дробей)
  const claude = cand(1, "claude", "mid", 2 / 6);
  assert.equal(pickAgent(input([claude, qwen], [n(1), n(2)])).agent?.agent.id, 1);
  assert.equal(pickAgent(input([claude, qwen], [n(2), n(1)])).agent?.agent.id, 2);
  // загрузка не обходит уровень модели: дешёвый свободный не берёт обычную задачу
  const cheap = cand(3, "qwen", "cheap");
  assert.equal(pickAgent(input([claude, cheap])).agent?.agent.id, 1);
});

test("engineLoadShare: доля сессий из предела, без своей сессии; доля лимита, если больше; сброшенное окно не в счёт", () => {
  const db = openDb(":memory:");
  setSetting(db, "engine_concurrency", JSON.stringify({ "pick-a": 4 }));
  const now = "2026-12-04 12:00:00";
  assert.equal(engineLoadShare(db, "pick-a", 0, now), 0);
  const r1 = holdEngine("pick-a");
  const r2 = holdEngine("pick-a");
  try {
    assert.equal(engineLoadShare(db, "pick-a", 0, now), 0.5);
    assert.equal(engineLoadShare(db, "pick-a", 1, now), 0.25, "своя сессия не считается");
    // недельный лимит больше доли сессий — берётся он
    saveLimitSnapshots(db, "pick-a", null, [{ window: "seven_day", utilization: 0.8, resets_at: "2026-12-10 17:00:00" }], "2026-12-04 11:00:00");
    assert.equal(engineLoadShare(db, "pick-a", 0, now), 0.8);
    // свежий снимок окна заменяет старый
    saveLimitSnapshots(db, "pick-a", null, [{ window: "seven_day", utilization: 0.1, resets_at: "2026-12-10 17:00:00" }], "2026-12-04 11:30:00");
    assert.equal(engineLoadShare(db, "pick-a", 0, now), 0.5);
  } finally {
    r1();
    r2();
  }
  // окно уже сброшено — его снимок не в счёт; движок без предела — только лимит
  saveLimitSnapshots(db, "pick-b", null, [{ window: "seven_day", utilization: 0.9, resets_at: "2026-12-04 11:00:00" }], "2026-12-03 10:00:00");
  assert.equal(engineLimitShare(db, "pick-b", now), 0);
  saveLimitSnapshots(db, "pick-b", null, [{ window: "five_hour", utilization: 1.4, resets_at: "2026-12-04 15:00:00" }], "2026-12-04 11:00:00");
  assert.equal(engineLoadShare(db, "pick-b", 0, now), 1, "больше 1 не бывает");
});

test("pickCandidates: загрузка — по разу на движок, только ненулевая", () => {
  const db = openDb(":memory:");
  const backend = getRoleByKey(db, "backend")!;
  const mk = (name: string, engine: string) => insertAgent(db, { name, role: "worker", engine, allowed_commands: [], role_id: backend.id });
  mk("c1", "claude");
  mk("c2", "claude");
  mk("q1", "qwen");
  const asked: string[] = [];
  const cs = pickCandidates(db, () => true, () => undefined, (e) => {
    asked.push(e);
    return e === "claude" ? 0.25 : 0;
  });
  assert.deepEqual(asked.sort(), ["claude", "qwen"]);
  assert.deepEqual(cs.map((c) => [c.agent.name, c.load]), [["c1", 0.25], ["c2", 0.25], ["q1", undefined]]);
});
