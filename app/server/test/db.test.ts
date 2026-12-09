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
import { appendOnlyOf } from "../src/core/rules.ts";

// LATEST — последняя старая миграция (user_version, migrate().to); номер схемы с файловыми — LATEST_SCHEMA_VERSION
const LATEST = MIGRATIONS.length;
const NOW = "2026-11-25 00:00";

function tables(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[];
  return rows.map((r) => r.name);
}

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

test("свежая база: последняя версия и таблица settings", () => {
  const db = openDb(":memory:");
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);
  assert.ok(tables(db).includes("settings"));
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

test("файл переоткрывается без повторного применения", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-db-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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

test("проекты: испорченный JSON в append_only, preview и area_roles даёт умолчания; CHECK agent_pick и kb_upkeep", () => {
  const db = openDb(":memory:");
  const id = addProject(db, "/old");
  assert.deepEqual(updateProject(db, id, { append_only: ["app/shared/src/index.ts"] })!.append_only, ["app/shared/src/index.ts"]);
  assert.deepEqual(appendOnlyOf(id), ["app/shared/src/index.ts"]);
  db.prepare("UPDATE projects SET append_only = 'не json' WHERE id = ?").run(id);
  assert.deepEqual(getProjectByPath(db, "/old")!.append_only, []);
  assert.deepEqual(appendOnlyOf(id), []);

  assert.deepEqual(updateProject(db, id, { preview: { command: "dev {port}", url_path: "/x" } })!.preview, { command: "dev {port}", url_path: "/x" });
  assert.equal(updateProject(db, id, { preview: null })!.preview, null);
  db.prepare("UPDATE projects SET preview = 'не json' WHERE id = ?").run(id);
  assert.equal(getProjectByPath(db, "/old")!.preview, null);

  assert.throws(() => db.prepare("UPDATE projects SET agent_pick = 'random' WHERE id = ?").run(id), /CHECK/);
  assert.throws(() => db.prepare("UPDATE projects SET kb_upkeep = 'x' WHERE id = ?").run(id), /CHECK/);
  db.prepare("UPDATE projects SET area_roles = '{bad' WHERE id = ?").run(id);
  assert.deepEqual(getProjectByPath(db, "/old")!.area_roles, { ...DEFAULT_AREA_ROLES });
  assert.deepEqual(updateProject(db, id, { agent_pick: "rotate", area_roles: { WEB: "mobile" } })!.area_roles, { WEB: "mobile" });
  assert.deepEqual(updateProject(db, id, { area_roles: null })!.area_roles, { ...DEFAULT_AREA_ROLES });
  db.close();
});

test("ограничения и каскады схемы: kb_links, notifications, task_questions, plan_kb_fill, kb_proposals, audit_log, topics, tasks.kind", () => {
  const db = openDb(":memory:");
  const pid = addProject(db, "/c");
  const S = "2026-11-28 10:00:00";
  addTask(db, pid, "T-1", "hold");

  // kb_links CHECK
  assert.throws(
    () => db.prepare("INSERT INTO kb_links (project_id, from_kind, from_id, to_kind, target, target_key) VALUES (?, 'plan', '1', 'page', 'x', 'x')").run(pid),
    /CHECK/,
  );

  // notifications CHECK и каскад
  db.prepare("INSERT INTO notifications (kind, project_id, task_id, title, text, url, time, read, channels) VALUES ('hold_question', ?, 'T-1', 't', 'x', '/p/1', ?, 0, '[\"app\"]')").run(pid, S);
  assert.throws(
    () => db.prepare("INSERT INTO notifications (kind, project_id, title, text, url, time) VALUES ('bad_kind', ?, 't', 'x', '/p/1', ?)").run(pid, S),
    /CHECK/,
  );
  assert.throws(
    () => db.prepare("INSERT INTO notifications (kind, project_id, title, text, url, time, read) VALUES ('merged', ?, 't', 'x', '/p/1', ?, 2)").run(pid, S),
    /CHECK/,
  );

  // task_questions FK и каскад
  const insQ = db.prepare("INSERT INTO task_questions (project_id, task_id, question, created) VALUES (?, ?, 'да?', ?)");
  insQ.run(pid, "T-1", NOW);
  assert.equal(db.prepare("SELECT options FROM task_questions").get()!.options, "[]");
  assert.throws(() => insQ.run(pid, "NOPE", NOW), /FOREIGN KEY/);

  // plans.kind kb_fill, plan_kb_fill FK/каскад и kb_proposals без plan_id
  const insPlan = db.prepare("INSERT INTO plans (project_id, goal, kind, status, engine, max_turns, created, updated) VALUES (?, 'g', ?, ?, 'e', 1, ?, ?)");
  const fillId = Number(insPlan.run(pid, "kb_fill", "running", S, S).lastInsertRowid);
  assert.throws(() => insPlan.run(pid, "weird", "ready", S, S), /CHECK/);
  // второй running-план разрешён: уникальный индекс plans_one_running снят миграцией SPR-77
  const secondRunning = Number(insPlan.run(pid, "tasks", "running", S, S).lastInsertRowid);
  assert.ok(secondRunning > fillId);
  const insFill = db.prepare("INSERT INTO plan_kb_fill (plan_id, budget_usd) VALUES (?, ?)");
  insFill.run(fillId, 2.5);
  assert.equal(db.prepare("SELECT fill FROM plan_kb_fill").get()!.fill, "[]");
  assert.throws(() => insFill.run(9999, null), /FOREIGN KEY/);
  db.prepare("INSERT INTO kb_proposals (project_id, plan_id, task_id, file, title, kind, body, created) VALUES (?, NULL, 'T-1', 'kb-out/1.md', 'Схема', 'free', 'x', ?)").run(pid, S);
  db.prepare("DELETE FROM plans WHERE id = ?").run(fillId);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM plan_kb_fill").get()!.n), 0);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM kb_proposals WHERE task_id = 'T-1'").get()!.n), 1);

  // topics CHECK/UNIQUE и tasks.topic_id ON DELETE SET NULL + tasks.kind CHECK
  const room = Number(db.prepare("INSERT INTO rooms (project_id, title, created) VALUES (?, 'r', ?)").run(pid, NOW).lastInsertRowid);
  const topic = Number(
    db.prepare("INSERT INTO topics (room_id, num, kind, title, status, author, created, updated) VALUES (?, 1, 'case', 't', 'signal', 'owner', ?, ?)").run(room, NOW, NOW).lastInsertRowid,
  );
  assert.throws(
    () => db.prepare("INSERT INTO topics (room_id, num, kind, title, status, author, created, updated) VALUES (?, 2, 'bug', 't', 'signal', 'o', ?, ?)").run(room, NOW, NOW),
    /CHECK/,
  );
  assert.throws(
    () => db.prepare("INSERT INTO topics (room_id, num, kind, title, status, author, created, updated) VALUES (?, 2, 'case', 't', 'new', 'o', ?, ?)").run(room, NOW, NOW),
    /CHECK/,
  );
  assert.throws(
    () => db.prepare("INSERT INTO topics (room_id, num, kind, title, status, author, created, updated) VALUES (?, 1, 'question', 't', 'open', 'o', ?, ?)").run(room, NOW, NOW),
    /UNIQUE/,
  );
  db.prepare("UPDATE tasks SET topic_id = ? WHERE project_id = ? AND id = 'T-1'").run(topic, pid);
  db.prepare("DELETE FROM topics WHERE id = ?").run(topic);
  assert.equal(db.prepare("SELECT topic_id FROM tasks WHERE project_id = ? AND id = 'T-1'").get(pid)!.topic_id, null);
  assert.throws(() => db.prepare("UPDATE tasks SET kind = 'robot' WHERE id = 'T-1'").run(), /CHECK/);

  // audit_log не удаляется при удалении проекта
  db.prepare(
    "INSERT INTO audit_log (at, actor, action, target, project_id, details, prev_hash, hash) VALUES ('2026-11-29 20:00:00', 'owner', 'project.create', 'project:1', ?, '{}', ?, ?)",
  ).run(pid, "0".repeat(64), "a".repeat(64));

  db.prepare("DELETE FROM projects WHERE id = ?").run(pid);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM notifications").get()!.n), 0);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM task_questions").get()!.n), 0);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM audit_log").get()!.n), 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  db.close();
});

// --- Тесты переноса данных с особой логикой ---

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
