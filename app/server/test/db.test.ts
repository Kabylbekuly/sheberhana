import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { FILE_MIGRATIONS, LATEST_SCHEMA_VERSION, migrate, openDb, schemaVersion } from "../src/db/index.ts";
import { getProjectByPath, updateProject } from "../src/db/projects.ts";
import { DEFAULT_AREA_ROLES } from "../src/runner/pick-agent.ts";
import { ensureLinks } from "../src/kb/links.ts";
import { appendOnlyOf } from "../src/core/rules.ts";

// LATEST — последняя старая миграция (user_version, migrate().to); номер схемы с файловыми — LATEST_SCHEMA_VERSION
const LATEST = MIGRATIONS.length;

test("clone_paths: миграция 40 → 41 на копии базы сохраняет проекты", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-clone-db-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = path.join(dir, "original.db");
  const db = new DatabaseSync(original);
  migrate(db, MIGRATIONS.filter((m) => m.version <= 40));
  db.prepare("INSERT INTO projects (name, path, created) VALUES (?, ?, ?)").run("old", "/old", "2026-11-29 00:00");
  db.close();
  const copy = path.join(dir, "copy.db");
  fs.copyFileSync(original, copy);
  const migrated = openDb(copy);
  assert.equal(schemaVersion(migrated), LATEST_SCHEMA_VERSION);
  assert.deepEqual(getProjectByPath(migrated, "/old")!.clone_paths, []);
  updateProject(migrated, getProjectByPath(migrated, "/old")!.id, { clone_paths: ["app/node_modules"] });
  assert.deepEqual(getProjectByPath(migrated, "/old")!.clone_paths, ["app/node_modules"]);
  assert.equal(migrated.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
  migrated.close();
  const unchanged = new DatabaseSync(original);
  assert.equal(schemaVersion(unchanged), 40);
  unchanged.close();
});

test("миграция 45 append_only: старый проект читается с пустым списком; правка, испорченная строка — пусто", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.filter((m) => m.version <= 44));
  db.prepare("INSERT INTO projects (name, path, created) VALUES (?, ?, ?)").run("old", "/old", "2026-11-29 00:00");
  assert.deepEqual(migrate(db), { from: 44, to: LATEST });
  const id = getProjectByPath(db, "/old")!.id;
  assert.deepEqual(getProjectByPath(db, "/old")!.append_only, []);
  assert.deepEqual(updateProject(db, id, { append_only: ["app/shared/src/index.ts"] })!.append_only, ["app/shared/src/index.ts"]);
  assert.deepEqual(appendOnlyOf(id), ["app/shared/src/index.ts"]);
  db.prepare("UPDATE projects SET append_only = 'не json' WHERE id = ?").run(id);
  assert.deepEqual(getProjectByPath(db, "/old")!.append_only, []);
  assert.deepEqual(appendOnlyOf(id), []);
  db.close();
});

test("миграция preview: старый проект читается с null; правка, null, испорченная строка — null", () => {
  // база только со старыми миграциями (до файловых) — как у владельца до этой задачи
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-preview-db-"));
  try {
    const file = path.join(dir, "q.db");
    const old = new DatabaseSync(file);
    migrate(old, MIGRATIONS);
    old.prepare("INSERT INTO projects (name, path, created) VALUES (?, ?, ?)").run("old", "/old", "2026-11-29 00:00");
    old.close();
    const m = openDb(file);
    const id = getProjectByPath(m, "/old")!.id;
    assert.equal(getProjectByPath(m, "/old")!.preview, null);
    assert.deepEqual(updateProject(m, id, { preview: { command: "dev {port}", url_path: "/x" } })!.preview, { command: "dev {port}", url_path: "/x" });
    assert.equal(updateProject(m, id, { preview: null })!.preview, null);
    m.prepare("UPDATE projects SET preview = 'не json' WHERE id = ?").run(id);
    assert.equal(getProjectByPath(m, "/old")!.preview, null);
    m.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tables(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[];
  return rows.map((r) => r.name);
}

test("свежая база: последняя версия и таблица settings", () => {
  const db = openDb(":memory:");
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);
  assert.ok(tables(db).includes("settings"));
  db.close();
});

test("миграция подзадач: колонка tasks.parent_id и индекс", () => {
  const db = openDb(":memory:");
  const cols = db.prepare("PRAGMA table_info(tasks)").all().map((r) => r.name);
  assert.ok(cols.includes("parent_id"));
  const idx = db.prepare("PRAGMA index_list(tasks)").all().map((r) => r.name);
  assert.ok(idx.includes("tasks_parent"));
  db.close();
});

test("повторный migrate ничего не меняет", () => {
  const db = openDb(":memory:");
  assert.deepEqual(migrate(db), { from: LATEST, to: LATEST });
  db.close();
});

test("упавшая миграция откатывается целиком", () => {
  const db = openDb(":memory:");
  const before = tables(db);
  const bad = [
    ...MIGRATIONS,
    { version: LATEST + 1, name: "bad", sql: "CREATE TABLE t1 (a); INSERT INTO nope VALUES (1);" },
  ];
  assert.throws(() => migrate(db, bad));
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);
  assert.deepEqual(tables(db), before);
  db.close();
});

test("база новее программы — ошибка", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA user_version = 99");
  assert.throws(() => migrate(db), /более новой версией/);
  db.close();
});

test("повторяющиеся и непоследовательные номера — ошибка", () => {
  const db = new DatabaseSync(":memory:");
  const m = (version: number) => ({ version, name: `m${version}`, sql: "SELECT 1" });
  assert.throws(() => migrate(db, [m(1), m(1)]));
  assert.throws(() => migrate(db, [m(1), m(3)]));
  assert.equal(schemaVersion(db), 0);
  db.close();
});

test("файл переоткрывается без повторного применения", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-db-"));
  const file = path.join(dir, "sheberhana.db");
  const db = openDb(file);
  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)").run("k", "v", "now");
  db.close();
  const db2 = openDb(file);
  assert.equal(schemaVersion(db2), LATEST_SCHEMA_VERSION);
  assert.equal((db2.prepare("SELECT value FROM settings WHERE key = 'k'").get() as { value: string }).value, "v");
  assert.deepEqual(migrate(db2), { from: LATEST, to: LATEST });
  db2.close();
});

const NOW = "2026-11-25 00:00";

function addProject(db: DatabaseSync, p = "/p"): number {
  const r = db.prepare("INSERT INTO projects (name, path, created) VALUES (?, ?, ?)").run("p", p, NOW);
  return Number(r.lastInsertRowid);
}

function addTask(db: DatabaseSync, projectId: number, id: string, status = "new"): void {
  db.prepare(
    "INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, created, updated) VALUES (?, ?, 't', 3, 'SERVER', 'P0', ?, 'b', ?, ?)",
  ).run(projectId, id, status, NOW, NOW);
}

function assertHas(actual: string[], expected: string[]): void {
  for (const e of expected) assert.ok(actual.includes(e), `нет «${e}» среди ${actual.join(", ")}`);
}

function columns(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.map((r) => r.name);
}

test("свежая база последней версии содержит все таблицы ядра", () => {
  const db = openDb(":memory:");
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);
  for (const t of [
    "projects",
    "tasks",
    "task_events",
    "agents",
    "models",
    "runs",
    "usage",
    "notifications",
    "task_questions",
    "audit_log",
    "rooms",
    "room_members",
    "topics",
    "topic_links",
    "room_messages",
    "proposals",
    "proposal_votes",
  ]) {
    assert.ok(tables(db).includes(t), t);
  }
  assert.ok(columns(db, "tasks").includes("check_cmd"));
  assert.ok(columns(db, "projects").includes("check_cmd"));
  assert.ok(!tables(db).includes("pipelines"));
  db.close();
});

test("база версии 1 обновляется до последней без потери settings", () => {
  const db = new DatabaseSync(":memory:");
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 1)), { from: 0, to: 1 });
  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)").run("k", "v", NOW);
  assert.deepEqual(migrate(db), { from: 1, to: LATEST });
  assert.equal((db.prepare("SELECT value FROM settings WHERE key = 'k'").get() as { value: string }).value, "v");
  assert.ok(tables(db).includes("tasks"));
  db.close();
});

test("миграция 3: у старого проекта commands = []", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 2));
  db.prepare("INSERT INTO projects (name, path, created) VALUES (?, ?, ?)").run("old", "/old", NOW);
  assert.deepEqual(migrate(db), { from: 2, to: LATEST });
  assert.ok(columns(db, "projects").includes("commands"));
  assert.equal((db.prepare("SELECT commands FROM projects").get() as { commands: string }).commands, "[]");
  db.close();
});

test("миграция 12: старые модели получают engine, name и tier", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 11));
  const ins = db.prepare("INSERT OR IGNORE INTO models (provider, model_id, connection) VALUES (?, ?, 'cli')");
  for (const [p, m] of [
    ["anthropic", "claude-opus-5-5"], ["anthropic", "claude-sonnet-5-5"], ["anthropic", "claude-haiku-5-5"],
    ["anthropic", "claude-fable-5-2"], ["google", "gemini-2.5-pro"], ["google", "gemini-2.5-flash"],
    ["openai", "gpt-x"],
  ] as const) ins.run(p, m);
  // до миграции 24: она удаляет модели движка gemini (отдельный тест ниже)
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 23)), { from: 11, to: 23 });
  const rows = db.prepare("SELECT model_id, engine, name, tier FROM models").all() as {
    model_id: string; engine: string; name: string; tier: string | null;
  }[];
  const by = Object.fromEntries(rows.map((r) => [r.model_id, r]));
  const want: Record<string, [string, string, string | null]> = {
    "claude-opus-5-5": ["claude", "Opus", "strong"],
    "claude-sonnet-5-5": ["claude", "Sonnet", "mid"],
    "claude-haiku-5-5": ["claude", "Haiku", "cheap"],
    "claude-fable-5-2": ["claude", "Fable", "strong"],
    "gemini-2.5-pro": ["gemini", "Gemini 2.5 Pro", "strong"],
    "gemini-2.5-flash": ["gemini", "Gemini 2.5 Flash", "cheap"],
    "gpt-x": ["codex", "gpt-x", null],
  };
  for (const [id, [engine, name, tier]] of Object.entries(want)) {
    assert.deepEqual([by[id]!.engine, by[id]!.name, by[id]!.tier], [engine, name, tier], id);
  }
  db.close();
});

test("миграция 16: в каталоге GPT-6 Astra для codex; своя запись владельца не меняется", () => {
  const fresh = openDb(":memory:");
  const row = fresh.prepare("SELECT engine, name, tier, connection, price_input, price_output FROM models WHERE provider = 'openai' AND model_id = 'gpt-6-astra'").get();
  assert.deepEqual({ ...row }, { engine: "codex", name: "GPT-6 Astra", tier: "strong", connection: "cli", price_input: 10, price_output: 50 }); // цены — миграция 37
  fresh.close();

  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 15));
  db.prepare(
    "INSERT INTO models (provider, model_id, engine, name, tier, connection, price_input) VALUES ('openai', 'gpt-6-astra', 'codex', 'Астра', 'mid', 'api_key', 2)",
  ).run();
  assert.deepEqual(migrate(db), { from: 15, to: LATEST });
  const rows = db.prepare("SELECT name, tier, connection, price_input FROM models WHERE model_id = 'gpt-6-astra'").all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ name: "Астра", tier: "mid", connection: "api_key", price_input: 2 }]);
  db.close();
});

test("миграция 22: пять моделей движка antigravity (google, cli, цены 0); gemini-2.5-* и своя запись не меняются", () => {
  const fresh = openDb(":memory:");
  const rows = fresh
    .prepare("SELECT provider, model_id, engine, name, tier, connection, price_input, price_output, price_cache_read, price_cache_write FROM models WHERE engine = 'antigravity' ORDER BY id")
    .all()
    .map((r) => ({ ...r }));
  // цены на свежей базе проставляет миграция 37: [вход, выход, чтение кэша, запись кэша]
  const row = (model_id: string, name: string, tier: string | null, p: number[]) => ({
    provider: "google", model_id, engine: "antigravity", name, tier, connection: "cli",
    price_input: p[0], price_output: p[1], price_cache_read: p[2], price_cache_write: p[3],
  });
  assert.deepEqual(rows, [
    row("gemini-4-neon-high", "Gemini 4 Neon", null, [0, 0, 0, 0]),
    row("gemini-4-carbon-high", "Gemini 4 Carbon", null, [1.5, 7.5, 0.075, 0]),
    row("gemini-4-argon-high", "Gemini 4 Argon", null, [2, 10, 0.1, 0]),
    row("gemini-4-hydrogen-high", "Gemini 4 Hydrogen", null, [2.7, 13.5, 0.135, 0]),
    row("gemini-3.8-flash-medium", "Gemini 3.8 Flash", "cheap", [0.75, 3.75, 0, 0]),
  ]);
  fresh.close();

  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 21));
  db.prepare("INSERT INTO models (provider, model_id, engine, name, tier, connection) VALUES ('google', 'gemini-2.5-pro', 'gemini', 'Gemini 2.5 Pro', 'strong', 'cli')").run();
  db.prepare(
    "INSERT INTO models (provider, model_id, engine, name, tier, connection, price_input) VALUES ('google', 'gemini-4-neon-high', 'antigravity', 'Неон', 'strong', 'api_key', 3)",
  ).run();
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 23)), { from: 21, to: 23 });
  const neon = db.prepare("SELECT name, tier, connection, price_input FROM models WHERE model_id = 'gemini-4-neon-high'").all();
  assert.deepEqual(neon.map((r) => ({ ...r })), [{ name: "Неон", tier: "strong", connection: "api_key", price_input: 3 }]);
  const pro = db.prepare("SELECT engine, name FROM models WHERE model_id = 'gemini-2.5-pro'").get();
  assert.deepEqual({ ...pro }, { engine: "gemini", name: "Gemini 2.5 Pro" });
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM models WHERE engine = 'antigravity'").get()!.n), 5);
  db.close();
});

test("миграция 24: модели движка gemini удаляются, если на них нет агента; запуски, расход, лимиты и antigravity целы", () => {
  const fresh = openDb(":memory:");
  assert.equal(Number(fresh.prepare("SELECT COUNT(*) AS n FROM models WHERE engine = 'gemini'").get()!.n), 0);
  assert.equal(Number(fresh.prepare("SELECT COUNT(*) AS n FROM models WHERE engine = 'antigravity'").get()!.n), 5);
  fresh.close();

  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 23));
  const model = db.prepare("INSERT INTO models (provider, model_id, engine, name, connection) VALUES ('google', ?, 'gemini', ?, 'cli')");
  model.run("gemini-2.5-pro", "Gemini 2.5 Pro");
  model.run("gemini-2.5-flash", "Gemini 2.5 Flash");
  db.prepare("INSERT INTO agents (name, role, engine, model) VALUES ('old-gem', 'worker', 'gemini', 'gemini-2.5-flash')").run();
  db.prepare("INSERT INTO projects (name, path, created) VALUES ('p', '/p', ?)").run(NOW);
  db.prepare("INSERT INTO runs (project_id, agent, role, engine, model, started, status) VALUES (1, 'dev-1', 'worker', 'gemini', 'gemini-2.5-pro', ?, 'done')").run(NOW);
  db.prepare("INSERT INTO usage (run_id, status, input, output, cost_usd, model) VALUES (1, 'done', 10, 20, 0.5, 'gemini-2.5-pro')").run();
  const limits = '{"engines":{"gemini":{"tokens":100}}}';
  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('engine_limits', ?, ?)").run(limits, NOW);

  assert.deepEqual(migrate(db), { from: 23, to: LATEST });
  assert.deepEqual(
    db.prepare("SELECT model_id FROM models WHERE engine = 'gemini'").all().map((r) => r.model_id),
    ["gemini-2.5-flash"],
  );
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM models WHERE engine = 'antigravity'").get()!.n), 5);
  const run = db.prepare("SELECT r.engine, r.model, u.input, u.output, u.cost_usd FROM runs r JOIN usage u ON u.run_id = r.id").get();
  assert.deepEqual({ ...run }, { engine: "gemini", model: "gemini-2.5-pro", input: 10, output: 20, cost_usd: 0.5 });
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'engine_limits'").get()!.value, limits);
  // повторный запуск — ничего не делает
  assert.deepEqual(migrate(db), { from: LATEST, to: LATEST });
  db.close();
});

test("миграция 19: у старого проекта agent_pick = off и таблица «область → роль» по умолчанию; CHECK режима", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 18));
  db.prepare(
    "INSERT INTO projects (name, path, main_branch, check_cmd, setup, conflict_zones, review, auto_merge, created) VALUES ('p', '/old', 'main', '', '', '[]', 0, 0, '2026-11-25 10:00')",
  ).run();
  assert.deepEqual(migrate(db), { from: 18, to: LATEST });
  const row = db.prepare("SELECT agent_pick, area_roles FROM projects WHERE path = '/old'").get();
  assert.deepEqual({ ...row }, { agent_pick: "off", area_roles: "" });
  const p = getProjectByPath(db, "/old")!;
  assert.equal(p.agent_pick, "off");
  assert.deepEqual(p.area_roles, { ...DEFAULT_AREA_ROLES });
  assert.throws(() => db.prepare("UPDATE projects SET agent_pick = 'random'").run(), /CHECK/);
  // испорченная таблица в базе — по умолчанию, проект читается
  db.prepare("UPDATE projects SET area_roles = '{bad'").run();
  assert.deepEqual(getProjectByPath(db, "/old")!.area_roles, { ...DEFAULT_AREA_ROLES });
  const u = updateProject(db, p.id, { agent_pick: "rotate", area_roles: { WEB: "mobile" } })!;
  assert.equal(u.agent_pick, "rotate");
  assert.deepEqual(u.area_roles, { WEB: "mobile" });
  assert.deepEqual(updateProject(db, p.id, { area_roles: null })!.area_roles, { ...DEFAULT_AREA_ROLES });
  db.close();
});

test("миграция 21 kb_links: таблица и индексы; старые страницы и задачи разбираются при первом обращении", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 20));
  db.prepare(
    "INSERT INTO projects (name, path, main_branch, check_cmd, setup, conflict_zones, review, auto_merge, created) VALUES ('p', '/old', 'main', '', '', '[]', 0, 0, '2026-11-25 10:00')",
  ).run();
  const pid = getProjectByPath(db, "/old")!.id;
  const page = (title: string, body: string) =>
    Number(
      db
        .prepare(
          "INSERT INTO kb_pages (project_id, parent_id, kind, title, body, position, version, updated_by, updated_by_kind, created, updated) VALUES (?, NULL, 'free', ?, ?, 0, 1, 'owner', 'owner', '2026-11-25 10:00:00', '2026-11-25 10:00:00')",
        )
        .run(pid, title, body).lastInsertRowid,
    );
  const dec = page("Решения", "");
  const arch = page("Архитектура", "См. [[Решения]] и [[SPR-3-SERVER-OLD]].");
  db.prepare(
    "INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, body, created, updated) VALUES (?, 'SPR-3-SERVER-OLD', 'Старая', 3, 'SERVER', 'P1', 'new', 'b', 'По [[Архитектура]]', '2026-11-25 10:00', '2026-11-25 10:00')",
  ).run(pid);

  assert.deepEqual(migrate(db), { from: 20, to: LATEST });
  assert.ok(tables(db).includes("kb_links") && tables(db).includes("kb_links_indexed"));
  const idx = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'kb_links' AND sql IS NOT NULL ORDER BY name")
    .all()
    .map((r) => r.name);
  assertHas(idx as string[], ["kb_links_from", "kb_links_to"]);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM kb_links").get()!.n), 0);

  assert.equal(ensureLinks(db, pid), true);
  assert.equal(ensureLinks(db, pid), false, "второй раз не разбирает");
  const rows = db
    .prepare("SELECT from_kind, from_id, to_kind, target, to_id FROM kb_links ORDER BY id")
    .all()
    .map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { from_kind: "page", from_id: String(arch), to_kind: "page", target: "Решения", to_id: String(dec) },
    { from_kind: "page", from_id: String(arch), to_kind: "task", target: "SPR-3-SERVER-OLD", to_id: "SPR-3-SERVER-OLD" },
    { from_kind: "task", from_id: "SPR-3-SERVER-OLD", to_kind: "page", target: "Архитектура", to_id: String(arch) },
  ]);
  assert.throws(
    () => db.prepare("INSERT INTO kb_links (project_id, from_kind, from_id, to_kind, target, target_key) VALUES (?, 'plan', '1', 'page', 'x', 'x')").run(pid),
    /CHECK/,
  );
  // удаление проекта уносит ссылки
  db.prepare("DELETE FROM projects WHERE id = ?").run(pid);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM kb_links").get()!.n), 0);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM kb_links_indexed").get()!.n), 0);
  db.close();
});

test("CHECK отклоняет неверные status и role", () => {
  const db = openDb(":memory:");
  const pid = addProject(db);
  assert.throws(() => addTask(db, pid, "T-1", "xxx"), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO agents (name, role, engine) VALUES ('a', 'boss', 'claude')").run(), /CHECK/);
  assert.throws(
    () => db.prepare("INSERT INTO models (provider, model_id, connection) VALUES ('x', 'y', 'web')").run(),
    /CHECK/,
  );
  db.close();
});

test("удаление проекта каскадно удаляет задачи, журнал, запуски и usage", () => {
  const db = openDb(":memory:");
  const pid = addProject(db);
  const other = addProject(db, "/q");
  addTask(db, pid, "T-1");
  addTask(db, other, "T-1");
  db.prepare("INSERT INTO task_events (project_id, task_id, time, who, text) VALUES (?, 'T-1', ?, 'lead', 'x')").run(pid, NOW);
  const run = db
    .prepare("INSERT INTO runs (project_id, task_id, agent, role, engine, started) VALUES (?, 'T-1', 'dev-1', 'worker', 'claude', ?)")
    .run(pid, "2026-11-25 00:00:00");
  db.prepare("INSERT INTO usage (run_id, status) VALUES (?, 'ok')").run(run.lastInsertRowid);
  db.prepare("DELETE FROM projects WHERE id = ?").run(pid);
  const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  assert.equal(count("tasks"), 1);
  assert.equal(count("task_events"), 0);
  assert.equal(count("runs"), 0);
  assert.equal(count("usage"), 0);
  db.close();
});

test("id задачи уникален в проекте, но повторяется между проектами", () => {
  const db = openDb(":memory:");
  const a = addProject(db, "/a");
  const b = addProject(db, "/b");
  addTask(db, a, "T-1");
  addTask(db, b, "T-1");
  assert.throws(() => addTask(db, a, "T-1"), /UNIQUE|PRIMARY/);
  db.close();
});

test("миграция 35 notifications: таблица, ограничения CHECK, индексы и каскадное удаление", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 34));
  const pid = addProject(db, "/n");
  assert.deepEqual(migrate(db), { from: 34, to: LATEST });

  assert.ok(tables(db).includes("notifications"));
  const cols = columns(db, "notifications");
  for (const c of ["id", "kind", "project_id", "task_id", "title", "text", "url", "time", "read", "channels"]) {
    assert.ok(cols.includes(c), c);
  }
  db.prepare(
    "INSERT INTO notifications (kind, project_id, task_id, title, text, url, time, read, channels) VALUES ('hold_question', ?, 'T-1', 't', 'x', '/p/1', '2026-11-28 10:00:00', 0, '[\"app\"]')",
  ).run(pid);
  assert.throws(
    () =>
      db
        .prepare(
          "INSERT INTO notifications (kind, project_id, title, text, url, time) VALUES ('bad_kind', ?, 't', 'x', '/p/1', '2026-11-28 10:00:00')",
        )
        .run(pid),
    /CHECK/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          "INSERT INTO notifications (kind, project_id, title, text, url, time, read) VALUES ('merged', ?, 't', 'x', '/p/1', '2026-11-28 10:00:00', 2)",
        )
        .run(pid),
    /CHECK/,
  );
  // удаление проекта каскадно удаляет его уведомления
  db.prepare("DELETE FROM projects WHERE id = ?").run(pid);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM notifications").get()!.n), 0);
  db.close();
});

test("миграция 40 plan_kind_kb_fill: старые планы и все ссылки на них целы, вид kb_fill, таблица потолка и разделов", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 39));
  const pid = addProject(db, "/f");
  const S = "2026-11-25 00:00:00";
  db.prepare(
    `INSERT INTO plans (id, project_id, goal, title, kind, status, engine, model, max_turns, summary, file_errors, created, updated, parallel, approved_at)
     VALUES (7, ?, 'цель', 'Название', 'task', 'approved', 'claude', 'm', 50, 'итог', '[{"file":"a","text":"b"}]', ?, ?, 3, ?)`,
  ).run(pid, S, S, S);
  addTask(db, pid, "T-1");
  db.prepare("UPDATE tasks SET plan_id = 7 WHERE id = 'T-1'").run();
  db.prepare("INSERT INTO kb_questions (project_id, plan_id, text, asked_by, created) VALUES (?, 7, 'вопрос?', 'lead', ?)").run(pid, S);
  db.prepare(
    "INSERT INTO kb_proposals (project_id, plan_id, file, title, kind, body, created) VALUES (?, 7, 'kb/a.md', 'А', 'free', 'тело', ?)",
  ).run(pid, S);
  // правка из задачи (без плана, миграция 39) переживает пересборку plans
  db.prepare(
    "INSERT INTO kb_proposals (project_id, plan_id, task_id, file, title, kind, body, created) VALUES (?, NULL, 'T-1', 'kb-out/b.md', 'Б', 'free', 'тело', ?)",
  ).run(pid, S);
  const orch = Number(db.prepare("INSERT INTO orchestras (project_id, goal, plan_id, created, updated) VALUES (?, 'цель', 7, ?, ?)").run(pid, S, S).lastInsertRowid);
  db.prepare("INSERT INTO orchestra_builds (orchestra_id, number, plan_id, created, updated) VALUES (?, 1, 7, ?, ?)").run(orch, S, S);

  assert.deepEqual(migrate(db), { from: 39, to: LATEST });

  const plan = db.prepare("SELECT * FROM plans WHERE id = 7").get()!;
  assert.equal(plan.title, "Название");
  assert.equal(plan.kind, "task");
  assert.equal(plan.parallel, 3);
  assert.equal(plan.approved_at, S);
  assert.equal(plan.file_errors, '[{"file":"a","text":"b"}]');
  // колонки plans те же, что до миграции
  assertHas(columns(db,"plans"), [
    "id", "project_id", "goal", "status", "engine", "model", "max_turns", "run_id",
    "summary", "questions", "error", "file_errors", "created", "updated", "kind",
    "parallel", "approved_at", "swarm_finished", "title",
  ]);
  assertHas(columns(db,"plan_kb_fill"), ["plan_id", "budget_usd", "fill"]);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM plan_kb_fill").get()!.n), 0);
  assert.equal(db.prepare("SELECT plan_id FROM tasks WHERE id = 'T-1'").get()!.plan_id, 7);
  assert.equal(db.prepare("SELECT plan_id FROM kb_questions").get()!.plan_id, 7);
  assert.equal(db.prepare("SELECT plan_id FROM orchestras").get()!.plan_id, 7);
  assert.equal(db.prepare("SELECT plan_id FROM orchestra_builds").get()!.plan_id, 7);
  const prop = db.prepare("SELECT * FROM kb_proposals WHERE plan_id = 7").get()!;
  assert.equal(prop.role, null);
  assert.equal(prop.sources, "[]");
  assert.equal(db.prepare("SELECT task_id FROM kb_proposals WHERE plan_id IS NULL").get()!.task_id, "T-1");
  for (const t of ["m40_task_plans", "m40_question_plans", "m40_orchestra_plans", "m40_build_plans", "m40_proposals", "plans_v40"]) {
    assert.ok(!tables(db).includes(t), t);
  }

  const ins = db.prepare("INSERT INTO plans (project_id, goal, kind, status, engine, max_turns, created, updated) VALUES (?, 'g', ?, ?, 'e', 1, ?, ?)");
  const fillId = Number(ins.run(pid, "kb_fill", "running", S, S).lastInsertRowid);
  assert.throws(() => ins.run(pid, "weird", "ready", S, S), /CHECK/);
  // один идущий план на проект — индекс пересоздан
  assert.throws(() => ins.run(pid, "tasks", "running", S, S), /UNIQUE/);
  const fill = db.prepare("INSERT INTO plan_kb_fill (plan_id, budget_usd) VALUES (?, ?)");
  fill.run(fillId, 2.5);
  assert.equal(db.prepare("SELECT fill FROM plan_kb_fill").get()!.fill, "[]");
  assert.throws(() => fill.run(9999, null), /FOREIGN KEY/);
  db.prepare("DELETE FROM plans WHERE id = ?").run(fillId);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM plan_kb_fill").get()!.n), 0);
  // удаление плана по-прежнему каскадно удаляет предложения и обнуляет ссылки
  db.prepare("DELETE FROM plans WHERE id = 7").run();
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM kb_proposals WHERE plan_id IS NOT NULL").get()!.n), 0);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM kb_proposals").get()!.n), 1);
  assert.equal(db.prepare("SELECT plan_id FROM tasks WHERE id = 'T-1'").get()!.plan_id, null);
  db.close();
});

test("миграция 36 task_questions: старая пауза читается без строки вопроса, каскад при удалении задачи", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 35));
  const pid = addProject(db, "/q");
  addTask(db, pid, "T-1", "hold");
  assert.deepEqual(migrate(db), { from: 35, to: LATEST });
  assertHas(columns(db,"task_questions"), ["project_id", "task_id", "question", "options", "details", "created"]);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM task_questions").get()!.n), 0);
  assert.equal(db.prepare("SELECT status FROM tasks WHERE id = 'T-1'").get()!.status, "hold");
  const ins = db.prepare("INSERT INTO task_questions (project_id, task_id, question, created) VALUES (?, ?, 'да?', ?)");
  ins.run(pid, "T-1", NOW);
  assert.equal(db.prepare("SELECT options FROM task_questions").get()!.options, "[]");
  assert.throws(() => ins.run(pid, "NOPE", NOW), /FOREIGN KEY/);
  db.prepare("DELETE FROM tasks WHERE id = 'T-1'").run();
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM task_questions").get()!.n), 0);
  db.close();
});

test("миграция 39: предложения плана переносятся без потерь, plan_id необязателен, у страниц нет пометки, режим проекта — apply", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 38));
  const pid = addProject(db, "/old39");
  const plan = Number(
    db
      .prepare(
        "INSERT INTO plans (project_id, goal, status, engine, max_turns, created, updated) VALUES (?, 'цель', 'ready', 'claude', 50, ?, ?)",
      )
      .run(pid, NOW, NOW).lastInsertRowid,
  );
  const page = Number(
    db
      .prepare(
        "INSERT INTO kb_pages (project_id, parent_id, kind, title, body, position, version, updated_by, updated_by_kind, created, updated, sources) VALUES (?, NULL, 'free', 'Схема', 'текст', 0, 1, 'owner', 'owner', ?, ?, ?)",
      )
      .run(pid, NOW, NOW, JSON.stringify(["src/db"])).lastInsertRowid,
  );
  db.prepare(
    "INSERT INTO kb_proposals (id, project_id, plan_id, page_id, file, title, kind, parent_id, body, base_version, status, created, decided) VALUES (7, ?, ?, ?, 'kb/a.md', 'Схема', 'free', NULL, 'новое', 1, 'accepted', ?, ?)",
  ).run(pid, plan, page, NOW, NOW);

  assert.deepEqual(migrate(db), { from: 38, to: LATEST });
  assert.deepEqual(
    { ...db.prepare("SELECT * FROM kb_proposals WHERE id = 7").get() },
    {
      id: 7, project_id: pid, plan_id: plan, page_id: page, file: "kb/a.md", title: "Схема", kind: "free", parent_id: null,
      body: "новое", base_version: 1, status: "accepted", created: NOW, decided: NOW, task_id: null,
      role: null, sources: "[]",
    },
  );
  // правка из задачи — без плана
  db.prepare(
    "INSERT INTO kb_proposals (project_id, plan_id, task_id, page_id, file, title, kind, body, created) VALUES (?, NULL, 'SPR-1-SERVER-X', ?, 'kb-out/1.md', 'Схема', 'free', 'x', ?)",
  ).run(pid, page, NOW);
  assert.equal(db.prepare("SELECT stale_by FROM kb_pages WHERE id = ?").get(page)!.stale_by, null);
  assert.equal(db.prepare("SELECT sources FROM kb_pages WHERE id = ?").get(page)!.sources, JSON.stringify(["src/db"]));
  assert.equal(db.prepare("SELECT kb_upkeep FROM projects WHERE id = ?").get(pid)!.kb_upkeep, "apply");
  assert.throws(() => db.prepare("UPDATE projects SET kb_upkeep = 'x' WHERE id = ?").run(pid), /CHECK/);
  // удаление плана по-прежнему удаляет его предложения каскадом; правка из задачи остаётся
  db.prepare("DELETE FROM plans WHERE id = ?").run(plan);
  assert.deepEqual(db.prepare("SELECT task_id FROM kb_proposals").all().map((r) => r.task_id), ["SPR-1-SERVER-X"]);
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'kb_proposals' AND sql IS NOT NULL").all();
  assert.deepEqual(idx.map((r) => r.name), ["kb_proposals_plan"]);
  db.close();
});

test("миграция 44 audit_log: таблица, индексы и сохранность записей при удалении проекта", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 43));
  const pid = addProject(db, "/audit44");
  assert.deepEqual(migrate(db), { from: 43, to: LATEST });

  assert.ok(tables(db).includes("audit_log"));
  assertHas(columns(db,"audit_log"), [
    "id",
    "at",
    "actor",
    "action",
    "target",
    "project_id",
    "details",
    "prev_hash",
    "hash",
  ]);
  const idx = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'audit_log' AND sql IS NOT NULL ORDER BY name")
    .all()
    .map((r) => r.name);
  assertHas(idx as string[], ["audit_log_actor_id", "audit_log_at", "audit_log_project_id"]);

  const zero = "0".repeat(64);
  db.prepare(
    "INSERT INTO audit_log (at, actor, action, target, project_id, details, prev_hash, hash) VALUES ('2026-11-29 20:00:00', 'owner', 'project.create', 'project:1', ?, '{}', ?, ?)",
  ).run(pid, zero, "a".repeat(64));
  // удаление проекта не удаляет строки audit_log и не рвёт цепочку
  db.prepare("DELETE FROM projects WHERE id = ?").run(pid);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM audit_log").get()!.n), 1);
  db.close();
});

test("миграция room (чат команды): таблицы и колонки; старая задача читается с topic_id = null; удаление темы обнуляет ссылку", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-room-db-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "q.db");
  const old = new DatabaseSync(file);
  migrate(old, MIGRATIONS);
  const pid = addProject(old, "/room");
  addTask(old, pid, "SPR-1-SERVER-OLD", "done");
  old.close();

  const db = openDb(file, { backupDir: path.join(dir, "backups") });
  t.after(() => db.close());
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);
  assertHas(columns(db, "rooms"), ["id", "project_id", "title", "spend_cap_day", "spend_cap_topic", "created"]);
  assertHas(columns(db, "room_members"), ["room_id", "kind", "agent_id", "name", "role", "on_duty"]);
  assertHas(columns(db, "topics"), [
    "room_id", "num", "kind", "title", "status", "author", "owner", "brief", "due", "conclusion", "decision_num",
    "plan_id", "orchestra_id", "severity", "env", "attempts", "reopened_from", "created", "updated", "closed",
  ]);
  assertHas(columns(db, "topic_links"), ["from_topic", "to_topic", "kind"]);
  assertHas(columns(db, "room_messages"), [
    "room_id", "topic_id", "author", "author_role", "text", "kind", "reply_to", "source", "external_id", "run_id", "attachments", "created",
  ]);
  assertHas(columns(db, "proposals"), ["topic_id", "num", "author", "title", "body", "pros", "cons", "status", "merged_into", "reason", "created"]);
  assertHas(columns(db, "proposal_votes"), ["proposal_id", "voter", "value", "reason", "voter_kind"]);
  assertHas(columns(db, "tasks"), ["topic_id"]);
  const idx = db.prepare("PRAGMA index_list(tasks)").all().map((r) => r.name as string);
  assertHas(idx, ["tasks_topic"]);

  const task = () => db.prepare("SELECT topic_id FROM tasks WHERE project_id = ? AND id = 'SPR-1-SERVER-OLD'").get(pid)!;
  assert.equal(task().topic_id, null);
  const room = Number(db.prepare("INSERT INTO rooms (project_id, title, created) VALUES (?, 'r', ?)").run(pid, NOW).lastInsertRowid);
  const row = db.prepare("SELECT spend_cap_day, spend_cap_topic FROM rooms WHERE id = ?").get(room)!;
  assert.deepEqual([row.spend_cap_day, row.spend_cap_topic], [10, 1]);
  const topic = Number(
    db
      .prepare("INSERT INTO topics (room_id, num, kind, title, status, author, created, updated) VALUES (?, 1, 'case', 't', 'signal', 'owner', ?, ?)")
      .run(room, NOW, NOW).lastInsertRowid,
  );
  // CHECK: неизвестные вид и статус, повтор номера в комнате
  assert.throws(
    () => db.prepare("INSERT INTO topics (room_id, num, kind, title, status, author, created, updated) VALUES (?, 2, 'bug', 't', 'signal', 'o', ?, ?)").run(room, NOW, NOW),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => db.prepare("INSERT INTO topics (room_id, num, kind, title, status, author, created, updated) VALUES (?, 2, 'case', 't', 'new', 'o', ?, ?)").run(room, NOW, NOW),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => db.prepare("INSERT INTO topics (room_id, num, kind, title, status, author, created, updated) VALUES (?, 1, 'question', 't', 'open', 'o', ?, ?)").run(room, NOW, NOW),
    /UNIQUE constraint failed/,
  );
  db.prepare("UPDATE tasks SET topic_id = ? WHERE project_id = ?").run(topic, pid);
  assert.equal(task().topic_id, topic);
  db.prepare("DELETE FROM topics WHERE id = ?").run(topic);
  assert.equal(task().topic_id, null);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("миграция users (SPR-46): владелец id = 1 с именем из настроек, люди из Telegram без дублей, участники проектов", () => {
  const USERS = "20261202-spr-46-server-users";
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS, FILE_MIGRATIONS.filter((f) => f.name < USERS));
  assert.ok(!tables(db).includes("users"));
  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('owner_name', 'Ерлан', ?)").run(NOW);
  const p1 = addProject(db, "/u1");
  const p2 = addProject(db, "/u2");
  const room = (pid: number) => Number(db.prepare("INSERT INTO rooms (project_id, title, created) VALUES (?, 'r', ?)").run(pid, NOW).lastInsertRowid);
  const r1 = room(p1);
  const r2 = room(p2);
  const member = (r: number, name: string, role: string, tg: number | null) =>
    Number(
      db
        .prepare("INSERT INTO room_members (room_id, kind, name, role, telegram_user_id, telegram_username) VALUES (?, 'human', ?, ?, ?, ?)")
        .run(r, name, role, tg, tg === null ? null : `u${tg}`).lastInsertRowid,
    );
  const anya1 = member(r1, "Аня", "tester", 5);
  member(r1, "Аня", "dev", null); // та же комната, другая роль без Telegram
  const anya2 = member(r2, "Анна", "dev", 5); // тот же человек в другом проекте
  const bob = member(r2, "Боб", "lead", 7);
  const nobody = member(r1, "Вера", "analyst", null);
  db.prepare("INSERT INTO room_invites (room_id, code, name, role, expires, used_at, member_id, created) VALUES (?, 'c1', 'Боб', 'lead', ?, ?, ?, ?)").run(
    r2,
    NOW,
    NOW,
    bob,
    NOW,
  );

  migrate(db);
  assert.ok(FILE_MIGRATIONS.some((f) => f.name === USERS));
  assertHas(columns(db, "users"), ["id", "name", "telegram_user_id", "telegram_username", "created", "disabled"]);
  assertHas(columns(db, "project_members"), ["project_id", "user_id", "role", "added", "added_by"]);
  assertHas(columns(db, "room_members"), ["user_id"]);
  assertHas(columns(db, "room_invites"), ["user_id"]);

  const users = db.prepare("SELECT id, name, telegram_user_id, telegram_username, disabled FROM users ORDER BY id").all();
  assert.deepEqual(
    users.map((u) => [u.id, u.name, u.telegram_user_id, u.telegram_username, u.disabled]),
    [
      [1, "Ерлан", null, null, 0],
      [2, "Аня", 5, "u5", 0],
      [3, "Боб", 7, "u7", 0],
    ],
  );
  const uid = (id: number) => db.prepare("SELECT user_id FROM room_members WHERE id = ?").get(id)!.user_id;
  assert.equal(uid(anya1), 2);
  assert.equal(uid(anya2), 2);
  assert.equal(uid(bob), 3);
  assert.equal(uid(nobody), null);
  assert.equal(db.prepare("SELECT user_id FROM room_invites WHERE code = 'c1'").get()!.user_id, 3);
  const pm = db.prepare("SELECT project_id, user_id, role, added_by FROM project_members ORDER BY project_id, user_id").all();
  assert.deepEqual(
    pm.map((r) => [r.project_id, r.user_id, r.role, r.added_by]),
    [
      [p1, 2, "member", 1],
      [p2, 2, "member", 1],
      [p2, 3, "member", 1],
    ],
  );
  // telegram_user_id уникален среди людей; роль участника проекта — из списка; пустое имя — нельзя
  assert.throws(() => db.prepare("INSERT INTO users (name, telegram_user_id, created) VALUES ('Дубль', 5, ?)").run(NOW), /UNIQUE constraint failed/);
  assert.throws(() => db.prepare("INSERT INTO users (name, created) VALUES ('', ?)").run(NOW), /CHECK constraint failed/);
  assert.throws(
    () => db.prepare("INSERT INTO project_members (project_id, user_id, role, added) VALUES (?, 3, 'admin', ?)").run(p1, NOW),
    /CHECK constraint failed/,
  );
  // удаление проекта убирает участников, люди остаются
  db.prepare("DELETE FROM projects WHERE id = ?").run(p2);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM project_members").get()!.n), 1);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM users").get()!.n), 3);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  db.close();
});

test("миграция users: без настройки owner_name владелец — «Владелец»", () => {
  const db = openDb(":memory:");
  assert.deepEqual(db.prepare("SELECT id, name, disabled FROM users").all().map((u) => [u.id, u.name, u.disabled]), [[1, "Владелец", 0]]);
  db.close();
});

test("миграция задач для человека (SPR-46): kind по умолчанию ai, assignee_user_id и closed_by, старые задачи не меняются", () => {
  const HUMAN = "20261202-spr-46-server-human_tasks";
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS, FILE_MIGRATIONS.filter((f) => f.name < HUMAN));
  assert.ok(!columns(db, "tasks").includes("kind"));
  const pid = addProject(db, "/h");
  addTask(db, pid, "SPR-1-API-OLD", "work");
  migrate(db);
  assert.ok(FILE_MIGRATIONS.some((f) => f.name === HUMAN));
  assertHas(columns(db, "tasks"), ["kind", "assignee_user_id", "closed_by"]);
  const row = db.prepare("SELECT kind, assignee_user_id, closed_by, status FROM tasks WHERE id = 'SPR-1-API-OLD'").get()!;
  assert.deepEqual([row.kind, row.assignee_user_id, row.closed_by, row.status], ["ai", null, null, "work"]);
  assert.throws(() => db.prepare("UPDATE tasks SET kind = 'robot' WHERE id = 'SPR-1-API-OLD'").run(), /CHECK/);
  db.prepare("UPDATE tasks SET kind = 'human', assignee_user_id = 1 WHERE id = 'SPR-1-API-OLD'").run();
  assert.ok((db.prepare("PRAGMA index_list(tasks)").all() as { name: string }[]).some((i) => i.name === "tasks_assignee"));
  db.close();
});
