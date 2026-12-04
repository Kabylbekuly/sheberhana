import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { AgentNameSchema, CreateProjectSchema } from "@sheberhana/shared";
import { deleteRole, insertRole } from "../src/db/roles.ts";
import { agentInstruction } from "../src/runner/worker.ts";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { LATEST_SCHEMA_VERSION, migrate, openDb, schemaVersion } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import {
  defaultAgentName,
  getAgentByName,
  getAgent,
  getModel,
  getModelByKey,
  agentBusy,
  insertAgent,
  insertModel,
  listActiveAgents,
  listAgents,
  listArchivedAgents,
  listModels,
  setAgentArchived,
  updateAgent,
  updateModel,
} from "../src/db/agents.ts";
import { finishRun, getRun, insertRun, insertUsage, listRuns, usageSince, usageSummary } from "../src/db/runs.ts";

const T0 = "2026-11-25 10:00";
const CLAUDE = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"];

function setup(): { db: DatabaseSync; pid: number } {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0);
  return { db, pid: p.id };
}

const AGY = ["gemini-4-neon-high", "gemini-4-carbon-high", "gemini-4-argon-high", "gemini-4-hydrogen-high", "gemini-3.8-flash-medium"];
const QWEN = ["qwen4-max", "qwen3.8-max", "qwen3.8-flash"];

test("свежая база: последняя версия, четыре модели Claude, GPT-6 Astra, пять Antigravity и три Qwen через cli с ценами каталога", () => {
  const db = openDb(":memory:");
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);
  const models = listModels(db);
  assert.deepEqual(models.map((m) => m.model_id), [...CLAUDE, "gpt-6-astra", ...AGY, ...QWEN]);
  for (const m of models) {
    const provider = m.model_id === "gpt-6-astra" ? "openai" : AGY.includes(m.model_id) ? "google" : QWEN.includes(m.model_id) ? "qwen" : "anthropic";
    assert.equal(m.provider, provider);
    assert.equal(m.connection, "cli");
    // цены — миграция 37 (подробно в api-models.test.ts); Fable, Neon и Qwen (подписка) без открытой цены — нули
    const noPrice = m.model_id === "claude-fable-5-2" || m.model_id === "gemini-4-neon-high" || QWEN.includes(m.model_id);
    assert.equal(m.price_input === 0, noPrice, m.model_id);
    assert.equal(m.price_output === 0, noPrice, m.model_id);
  }
  db.close();
});

test("миграция 4 на базе версии 3 сохраняет запуски, agent_id пуст", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 3));
  db.prepare("INSERT INTO projects (name, path, created) VALUES (?, ?, ?)").run("old", "/old", T0);
  db.prepare(
    "INSERT INTO models (provider, model_id, connection, price_input) VALUES ('anthropic', 'claude-opus-5-5', 'api_key', 15)",
  ).run();
  db.prepare(
    `INSERT INTO runs (project_id, task_id, agent, role, engine, model, started, status)
     VALUES (1, 'T-1', 'dev-1', 'worker', 'claude', 'sonnet', '2026-11-25 10:00:00', 'done')`,
  ).run();
  assert.deepEqual(migrate(db), { from: 3, to: MIGRATIONS.length });
  const runs = listRuns(db, { projectId: 1 });
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.agent, "dev-1");
  assert.equal(runs[0]?.task_id, "T-1");
  assert.ok(!("agent_id" in runs[0]!));
  const raw = db.prepare("SELECT agent_id FROM runs").get() as { agent_id: unknown };
  assert.equal(raw.agent_id, null);
  // уже заведённая модель не перезаписывается засевом
  const opus = getModelByKey(db, "anthropic", "claude-opus-5-5");
  assert.equal(opus?.connection, "api_key");
  assert.equal(opus?.price_input, 15);
  assert.equal(listModels(db).length, 13); // 4 Claude + gpt-6-astra (миграция 16) + 5 antigravity (миграция 22) + 3 qwen (20261211-spr-67)
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'runs_agent'").get();
  assert.ok(idx);
  db.close();
});

test("updateAgent: меняет и снимает поля, несуществующий — undefined", () => {
  const { db } = setup();
  const a = insertAgent(db, {
    name: "dev-1", role: "worker", engine: "claude", model: "claude-opus-5-5", instruction: "делай",
    allowed_commands: ["sheber"], budget_usd: 5, budget_tokens: 1000,
  });
  assert.deepEqual(getAgent(db, a.id), a);
  assert.equal(getAgent(db, 999), undefined);

  const u = updateAgent(db, a.id, { role: "reviewer", engine: "codex", allowed_commands: ["sheber", "git"], budget_usd: 2.5 });
  assert.equal(u?.role, "reviewer");
  assert.equal(u?.engine, "codex");
  assert.deepEqual(u?.allowed_commands, ["sheber", "git"]);
  assert.equal(u?.budget_usd, 2.5);
  assert.equal(u?.model, "claude-opus-5-5");
  assert.equal(u?.name, "dev-1");
  const raw = db.prepare("SELECT allowed_commands FROM agents WHERE id = ?").get(a.id) as { allowed_commands: string };
  assert.equal(raw.allowed_commands, JSON.stringify(["sheber", "git"]));

  const c = updateAgent(db, a.id, { model: null, instruction: null, budget_usd: null, budget_tokens: null });
  assert.ok(c);
  for (const key of ["model", "instruction", "budget_usd", "budget_tokens"]) assert.ok(!(key in c), key);
  const nulls = db.prepare("SELECT model, instruction, budget_usd, budget_tokens FROM agents WHERE id = ?").get(a.id);
  assert.deepEqual({ ...nulls }, { model: null, instruction: null, budget_usd: null, budget_tokens: null });

  assert.deepEqual(updateAgent(db, a.id, {}), c);
  assert.equal(updateAgent(db, 999, { role: "lead" }), undefined);
});

test("updateModel: цены и подключение; getModel, getModelByKey", () => {
  const { db } = setup();
  const sonnet = getModelByKey(db, "anthropic", "claude-sonnet-5-5");
  assert.ok(sonnet);
  assert.deepEqual(getModel(db, sonnet.id), sonnet);
  assert.equal(getModel(db, 999), undefined);
  assert.equal(getModelByKey(db, "anthropic", "нет"), undefined);
  assert.equal(getModelByKey(db, "openai", "claude-sonnet-5-5"), undefined);

  const u = updateModel(db, sonnet.id, {
    connection: "api_key", price_input: 3, price_output: 15, price_cache_read: 0.3, price_cache_write: 3.75,
  });
  assert.deepEqual(u, {
    id: sonnet.id, provider: "anthropic", model_id: "claude-sonnet-5-5", connection: "api_key",
    engine: "claude", name: "Sonnet", tier: "mid",
    price_input: 3, price_output: 15, price_cache_read: 0.3, price_cache_write: 3.75,
  });
  const p = updateModel(db, sonnet.id, { price_output: 20 });
  assert.equal(p?.price_output, 20);
  assert.equal(p?.price_input, 3);
  assert.equal(p?.connection, "api_key");
  assert.equal(updateModel(db, 999, { price_input: 1 }), undefined);

  const m = insertModel(db, {
    provider: "openai", model_id: "gpt", connection: "api_key",
    price_input: 1, price_output: 2, price_cache_read: 0, price_cache_write: 0,
  });
  assert.deepEqual(getModelByKey(db, "openai", "gpt"), m);
  assert.equal(m.engine, "codex");
  assert.equal(m.name, "gpt");
  assert.equal(m.tier, null);

  // движка gemini нет: модель google без движка — у antigravity
  const g = insertModel(db, {
    provider: "google", model_id: "gemini-4-x", connection: "cli",
    price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0,
  });
  assert.equal(g.engine, "antigravity");
});

test("updateModel: name и tier, tier сбрасывается в null", () => {
  const { db } = setup();
  const m = getModelByKey(db, "anthropic", "claude-haiku-5-5")!;
  assert.equal(m.tier, "cheap");
  const u = updateModel(db, m.id, { name: "Хайку", tier: "mid" });
  assert.deepEqual([u?.name, u?.tier], ["Хайку", "mid"]);
  assert.equal(updateModel(db, m.id, { tier: null })?.tier, null);
  assert.equal(getModel(db, m.id)?.name, "Хайку");
});

test("запуск с agent_id читается обратно; удаление агента обнуляет agent_id", () => {
  const { db, pid } = setup();
  const a = insertAgent(db, { name: "dev-1", role: "worker", engine: "claude", allowed_commands: [] });
  const r = insertRun(db, {
    project_id: pid, task_id: "T-1", agent: "dev-1", agent_id: a.id, role: "worker", engine: "claude", started: "2026-11-25 10:00:00",
  });
  assert.equal(r.agent_id, a.id);
  assert.equal(getRun(db, r.id)?.agent_id, a.id);
  const plain = insertRun(db, { project_id: pid, task_id: null, agent: "lead", role: "lead", engine: "claude", started: "2026-11-25 10:00:00" });
  assert.ok(!("agent_id" in plain));
  db.prepare("DELETE FROM agents WHERE id = ?").run(a.id);
  assert.ok(!("agent_id" in getRun(db, r.id)!));
});

test("usageSince и usageSummary с agentId не видят чужих и безымянных запусков", () => {
  const { db, pid } = setup();
  const a = insertAgent(db, { name: "dev-1", role: "worker", engine: "claude", allowed_commands: [] });
  const b = insertAgent(db, { name: "dev-2", role: "worker", engine: "claude", allowed_commands: [] });
  const add = (agentId: number | undefined, task: string, started: string, tokens: number, cost: number, status = "ok"): void => {
    const run = insertRun(db, {
      project_id: pid, task_id: task, agent: "dev", role: "worker", engine: "claude", model: "sonnet", started,
      ...(agentId !== undefined ? { agent_id: agentId } : {}),
    });
    finishRun(db, run.id, { finished: started, status: "done", exit_code: 0, seconds: 10 });
    insertUsage(db, {
      run_id: run.id, status, turns: 1, input: tokens, output: 0, cache_read: 0, cache_write: 0, cost_usd: cost, model: "sonnet",
    });
  };
  add(a.id, "T-A1", "2026-11-25 10:00:00", 100, 0.1);
  add(a.id, "T-A2", "2026-11-25 11:00:00", 200, 0.2, "error");
  add(b.id, "T-B", "2026-11-25 10:30:00", 1000, 1);
  add(undefined, "T-N", "2026-11-25 10:30:00", 5000, 5);

  const sa = usageSince(db, "2026-11-25 00:00:00", undefined, a.id);
  assert.equal(sa.tokens, 300);
  assert.ok(Math.abs(sa.cost_usd - 0.3) < 1e-9);
  assert.equal(usageSince(db, "2026-11-25 10:30:00", pid, a.id).tokens, 200);
  assert.equal(usageSince(db, "2026-11-25 00:00:00", pid + 1, a.id).tokens, 0);
  assert.equal(usageSince(db, "2026-11-25 00:00:00", undefined, 999).tokens, 0);
  assert.equal(usageSince(db, "2026-11-25 00:00:00").tokens, 6300);

  const s = usageSummary(db, "task", undefined, a.id);
  assert.deepEqual(s.rows.map((r) => r.key), ["T-A2", "T-A1"]);
  assert.equal(s.total.runs, 2);
  assert.equal(s.total.tokens, 300);
  assert.equal(s.failed, 1);
  const sp = usageSummary(db, "task", pid, b.id);
  assert.deepEqual(sp.rows.map((r) => r.key), ["T-B"]);
  assert.equal(sp.failed, 0);
  assert.equal(usageSummary(db, "task", pid + 1, a.id).rows.length, 0);
  assert.equal(usageSummary(db, "task").total.runs, 4);
});

test("уровень агента: пишется, читается, правка null убирает", () => {
  const { db } = setup();
  const a = insertAgent(db, { name: "lv", role: "worker", engine: "claude", allowed_commands: [], level: "senior" });
  assert.equal(a.level, "senior");
  assert.equal(getAgent(db, a.id)!.level, "senior");
  assert.equal(updateAgent(db, a.id, { level: "junior" })!.level, "junior");
  assert.equal(updateAgent(db, a.id, { level: null })!.level, undefined);
  assert.equal(insertAgent(db, { name: "nolv", role: "worker", engine: "claude", allowed_commands: [] }).level, undefined);
});

test("агент, созданный до миграции уровня, читается без уровня", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 9));
  db.prepare("INSERT INTO agents (name, role, engine, allowed_commands) VALUES ('old', 'worker', 'claude', '[]')").run();
  migrate(db);
  const a = getAgent(db, 1)!;
  assert.equal(a.name, "old");
  assert.equal(a.level, undefined);
});

// --- агент = роль × модель ---

const NINE: [string, "worker" | "reviewer" | "lead", string][] = [
  ["junior-dev", "worker", "backend"],
  ["dev", "worker", "backend"],
  ["senior-dev", "worker", "backend"],
  ["frontend-dev", "worker", "frontend"],
  ["backend-dev", "worker", "backend"],
  ["test-fixer", "worker", "qa"],
  ["reviewer", "reviewer", "devlead"],
  ["senior-reviewer", "reviewer", "devlead"],
  ["lead", "lead", "techlead"],
];

test("миграция 14: девять нынешних агентов получают роль, прочие поля не меняются, чужие — без роли", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 13));
  const ins = db.prepare(
    `INSERT INTO agents (name, role, engine, model, instruction, allowed_commands, budget_usd, budget_tokens, level)
     VALUES (?, ?, 'claude', 'claude-opus-5-5', ?, '["npm test"]', 1.5, 1000, 'middle')`,
  );
  for (const [name, role] of NINE) ins.run(name, role, `инструкция ${name}`);
  ins.run("my-agent", "worker", "своя");
  const before = db.prepare("SELECT * FROM agents ORDER BY id").all();
  assert.deepEqual(migrate(db), { from: 13, to: MIGRATIONS.length });
  const after = db.prepare("SELECT * FROM agents ORDER BY id").all();
  assert.equal(after.length, 10);
  const roleKey = (id: unknown) =>
    id === null ? null : (db.prepare("SELECT key FROM roles WHERE id = ?").get(id as number)!.key as string);
  after.forEach((row, i) => {
    const { role_id, archived_at, ...rest } = row;
    assert.equal(archived_at, null); // колонка архива появилась позже: у старых агентов пусто
    assert.deepEqual(rest, { ...before[i] });
    assert.equal(roleKey(role_id), i < 9 ? NINE[i]![2] : null, String(row.name));
  });
  // права роли совпадают с видом прав агента
  for (const a of after.slice(0, 9).map((r) => getAgent(db, r.id as number)!)) {
    const rights = db.prepare("SELECT rights FROM roles WHERE id = ?").get(a.role_id!)!.rights;
    assert.equal(rights, a.role, a.name);
  }
  assert.equal(getAgentByName(db, "my-agent")!.role_id, undefined);
});

test("role_id: пишется, читается, правка null снимает; удаление роли обнуляет", () => {
  const { db } = setup();
  const role = insertRole(db, { key: "custom", title: "Своя", rights: "worker", summary: "", instruction: "" });
  const a = insertAgent(db, { name: "r", role: "worker", engine: "claude", allowed_commands: [], role_id: role.id });
  assert.equal(a.role_id, role.id);
  assert.equal(updateAgent(db, a.id, { role_id: null })!.role_id, undefined);
  assert.equal(updateAgent(db, a.id, { role_id: role.id })!.role_id, role.id);
  deleteRole(db, role.id);
  assert.equal(getAgent(db, a.id)!.role_id, undefined);
});

test("имя по умолчанию: ключ роли и короткое имя модели в нижнем регистре, пробелы → дефис", () => {
  assert.equal(defaultAgentName("techlead", { name: "Fable", model_id: "claude-fable-5-2" }), "techlead-fable");
  assert.equal(
    defaultAgentName("backend", { name: "Gemini 2.5 Pro", model_id: "gemini-2.5-pro" }),
    "backend-gemini-2.5-pro",
  );
  assert.equal(defaultAgentName("qa", { name: "", model_id: "fake-1" }), "qa-fake-1");
  assert.equal(defaultAgentName("qa", { model_id: "x" }), "qa-x");
  for (const n of ["techlead-fable", "backend-gemini-2.5-pro"]) assert.ok(AgentNameSchema.safeParse(n).success);
});

test("инструкция при запуске: роль, затем своя через пустую строку; без роли — как раньше", () => {
  const { db } = setup();
  const role = insertRole(db, { key: "custom", title: "Своя", rights: "worker", summary: "", instruction: "Роль.\n" });
  const base = { role: "worker" as const, engine: "claude", allowed_commands: [] };
  const both = insertAgent(db, { ...base, name: "both", role_id: role.id, instruction: " Своя. " });
  const onlyRole = insertAgent(db, { ...base, name: "only-role", role_id: role.id });
  const noRole = insertAgent(db, { ...base, name: "no-role", instruction: "Своя." });
  const empty = insertAgent(db, { ...base, name: "empty" });
  assert.equal(agentInstruction(db, both), "Роль.\n\nСвоя.");
  assert.equal(agentInstruction(db, onlyRole), "Роль.");
  assert.equal(agentInstruction(db, noRole), "Своя.");
  assert.equal(agentInstruction(db, empty), "");
  const blank = insertRole(db, { key: "blank", title: "Пустая", rights: "worker", summary: "", instruction: "" });
  assert.equal(agentInstruction(db, updateAgent(db, both.id, { role_id: blank.id })!), "Своя.");
});

test("архив агента: строка и запуски остаются, списки и занятость", () => {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-arch" }), T0);
  const a = insertAgent(db, { name: "old", role: "worker", engine: "fake", allowed_commands: [] });
  const b = insertAgent(db, { name: "new", role: "worker", engine: "fake", allowed_commands: [] });
  const run = insertRun(db, { project_id: p.id, task_id: "SPR-1-X-A", agent: "old", agent_id: a.id, role: "worker", engine: "fake", started: "2026-11-25 10:00:00" });
  assert.equal(agentBusy(db, a.id), true);
  assert.equal(agentBusy(db, b.id), false);
  finishRun(db, run.id, { finished: "2026-11-25 10:01:00", status: "ok", exit_code: 0, seconds: 60 });
  assert.equal(agentBusy(db, a.id), false);

  assert.equal(setAgentArchived(db, a.id, "2026-12-01 12:00:00")!.archived_at, "2026-12-01 12:00:00");
  // повторное архивирование время не меняет
  assert.equal(setAgentArchived(db, a.id, "2026-12-02 12:00:00")!.archived_at, "2026-12-01 12:00:00");
  assert.deepEqual(listActiveAgents(db).map((x) => x.id), [b.id]);
  assert.deepEqual(listArchivedAgents(db).map((x) => x.id), [a.id]);
  assert.deepEqual(listAgents(db).map((x) => x.id), [a.id, b.id]);
  assert.equal(getRun(db, run.id)!.agent_id, a.id);

  assert.equal(setAgentArchived(db, a.id, null)!.archived_at, undefined);
  assert.deepEqual(listActiveAgents(db).map((x) => x.id), [a.id, b.id]);
});
