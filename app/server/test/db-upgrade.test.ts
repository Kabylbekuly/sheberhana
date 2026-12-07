import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_ROUTING, STARTUP_ROLES, cardBodyGaps } from "@sheberhana/shared";
import { MIGRATIONS } from "../src/db/migrations.ts";
import {
  FILE_MIGRATIONS,
  LATEST_SCHEMA_VERSION,
  appliedFileMigrations,
  migrate,
  openDb,
  schemaVersion,
} from "../src/db/index.ts";
import { getAgent, getModelByKey, listModels } from "../src/db/agents.ts";
import { getPage } from "../src/db/kb.ts";
import { listMcpKeys } from "../src/db/mcp-keys.ts";
import { insertNotification, listNotifications } from "../src/db/notifications.ts";
import { getOrchestra, getOrchestraBuild, listOrchestraMessages } from "../src/db/orchestra.ts";
import { listPairSessions } from "../src/db/pair.ts";
import { getPlan } from "../src/db/plans.ts";
import { getProject } from "../src/db/projects.ts";
import { listRoles } from "../src/db/roles.ts";
import { listRuns } from "../src/db/runs.ts";
import { getSetting } from "../src/db/settings.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { ensureLinks } from "../src/kb/links.ts";
import { DEFAULT_AREA_ROLES } from "../src/runner/pick-agent.ts";

// Сводный тест обновления старых схем до последней версии (заменяет россыпь тестов отдельных миграций).

const LATEST = MIGRATIONS.length;
const T0 = "2026-11-25 10:00";
const S0 = "2026-11-25 10:00:00";
const TEMPLATE_BODY = "## Цель\n<!-- шаблон -->\n\n## Что сделать\n- [ ]\n";

function tables(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
}

function columns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name);
}

function assertHas(actual: string[], expected: string[]): void {
  for (const e of expected) assert.ok(actual.includes(e), `нет «${e}» среди ${actual.join(", ")}`);
}

test("обновление с версии 1 (самая старая схема, только settings) до последней: данные и сиды целы", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys = ON");
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 1)), { from: 0, to: 1 });
  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('custom_k', 'v1', ?)").run(S0);

  assert.deepEqual(migrate(db), { from: 1, to: LATEST });
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);
  assert.deepEqual(appliedFileMigrations(db), FILE_MIGRATIONS.map((f) => f.name));
  assert.equal(getSetting(db, "custom_k"), "v1");
  assert.deepEqual(JSON.parse(getSetting(db, "routing")!), DEFAULT_ROUTING);
  assert.equal(listModels(db).length, 13);
  assert.deepEqual(listRoles(db).map((r) => r.key), STARTUP_ROLES.map((r) => r.key));
  assert.equal(
    Number((db.prepare("SELECT COUNT(*) AS n FROM role_models").get() as { n: number }).n),
    STARTUP_ROLES.length,
  );
  assert.deepEqual(
    db.prepare("SELECT id, name, disabled FROM users").all().map((u) => [u.id, u.name, u.disabled]),
    [[1, "Владелец", 0]],
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  // повторный вызов — без изменений
  assert.deepEqual(migrate(db), { from: LATEST, to: LATEST });
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);
});

test("обновление с версии 2 (самая старая схема с данными ядра) на файле до последней: все таблицы и умолчания целы", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-upgrade-v2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = path.join(dir, "original.db");
  const copy = path.join(dir, "copy.db");

  const old = new DatabaseSync(original);
  old.exec("PRAGMA foreign_keys = ON");
  migrate(old, MIGRATIONS.slice(0, 2));
  old.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('k', 'saved', ?)").run(S0);
  // своя настройка routing до миграции 7 — INSERT OR IGNORE её не перезаписывает
  old.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('routing', '{\"custom\":1}', ?)").run(S0);
  old.prepare("INSERT INTO projects (name, path, check_cmd, created) VALUES ('old', '/old', 'npm test', ?)").run(T0);
  old.prepare(
    `INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, body, created, updated)
     VALUES (1, 'SPR-1-SERVER-OLD', 'Старая задача', 1, 'SERVER', 'P1', 'work', 'task/SPR-1-SERVER-OLD', ?, ?, ?)`,
  ).run(TEMPLATE_BODY, T0, T0);
  old.prepare(
    `INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, created, updated)
     VALUES (1, 'SPR-1-SERVER-HOLD', 'На паузе', 1, 'SERVER', 'P2', 'hold', 'task/SPR-1-SERVER-HOLD', ?, ?)`,
  ).run(T0, T0);
  old.prepare("INSERT INTO task_events (project_id, task_id, time, who, text) VALUES (1, 'SPR-1-SERVER-OLD', ?, 'dev-1', 'шаг')").run(T0);
  old.prepare("INSERT INTO agents (name, role, engine, allowed_commands) VALUES ('my-agent', 'worker', 'claude', '[]')").run();
  // своя запись модели в каталоге и пользовательская модель — засевы их не затирают
  old.prepare("INSERT INTO models (provider, model_id, connection, price_input) VALUES ('anthropic', 'claude-opus-5-5', 'api_key', 15)").run();
  old.prepare("INSERT INTO models (provider, model_id, connection) VALUES ('openai', 'gpt-x', 'cli')").run();
  old.prepare(
    `INSERT INTO runs (project_id, task_id, agent, role, engine, model, started, status)
     VALUES (1, 'SPR-1-SERVER-OLD', 'dev-1', 'worker', 'claude', 'sonnet', ?, 'done')`,
  ).run(S0);
  old.prepare("INSERT INTO usage (run_id, status, input, output, cost_usd, model) VALUES (1, 'done', 100, 50, 0.5, 'sonnet')").run();
  old.close();

  fs.copyFileSync(original, copy);
  const db = openDb(copy, { backupDir: path.join(dir, "backups") });
  t.after(() => db.close());

  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);
  assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  // исходный файл не тронут
  const unchanged = new DatabaseSync(original);
  assert.equal(schemaVersion(unchanged), 2);
  unchanged.close();

  // settings
  assert.equal(getSetting(db, "k"), "saved");
  assert.equal(getSetting(db, "routing"), '{"custom":1}');

  // projects: все умолчания последующих миграций
  const p = getProject(db, 1)!;
  assert.equal(p.name, "old");
  assert.equal(p.check, "npm test");
  assert.deepEqual(p.commands, []);
  assert.equal(p.archived, false);
  assert.equal(p.description, "");
  assert.deepEqual(p.stack, []);
  assert.equal(p.goal, "");
  assert.equal(p.rules, "");
  assert.deepEqual(p.links, []);
  assert.equal(p.max_runners, 2);
  assert.equal(p.default_budget_usd, undefined);
  assert.equal(p.agent_pick, "off");
  assert.deepEqual(p.area_roles, { ...DEFAULT_AREA_ROLES });
  assert.equal(p.check_fast, "");
  assert.equal(p.merge_check, "");
  assert.equal(p.auto_start, false);
  assert.equal(p.push_after_merge, undefined);
  assert.equal(p.chain_mode, undefined);
  assert.deepEqual(p.clone_paths, []);
  assert.deepEqual(p.append_only, []);
  assert.equal(p.preview, null);
  assert.equal((db.prepare("SELECT kb_upkeep FROM projects WHERE id = 1").get() as { kb_upkeep: string }).kb_upkeep, "apply");

  // tasks & task_events
  const task = getTask(db, 1, "SPR-1-SERVER-OLD")!;
  assert.equal(task.title, "Старая задача");
  assert.equal(task.status, "work");
  assert.ok(!("complexity" in task) && !("complexity_auto" in task));
  assert.ok(!("plan_id" in task) && !("estimate_min" in task) && !("parent_id" in task));
  const rawTask = db
    .prepare("SELECT kind, assignee_user_id, closed_by, topic_id, card_gaps FROM tasks WHERE id = 'SPR-1-SERVER-OLD'")
    .get() as Record<string, unknown>;
  assert.deepEqual({ ...rawTask }, {
    kind: "ai",
    assignee_user_id: null,
    closed_by: null,
    topic_id: null,
    card_gaps: cardBodyGaps(TEMPLATE_BODY),
  });
  assert.equal(getTask(db, 1, "SPR-1-SERVER-HOLD")!.status, "hold");
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM task_questions").get() as { n: number }).n), 0);

  const events = listEvents(db, 1, "SPR-1-SERVER-OLD");
  assert.deepEqual(events.map((e) => [e.who, e.text, e.kind]), [["dev-1", "шаг", "note"]]);
  assert.equal((db.prepare("SELECT run_id FROM task_events").get() as { run_id: unknown }).run_id, null);

  // agents
  const agent = getAgent(db, 1)!;
  assert.equal(agent.name, "my-agent");
  assert.equal(agent.level, undefined);
  assert.equal(agent.role_id, undefined);
  assert.equal(agent.archived_at, undefined);

  // models: свои записи не перезаписаны, новые движки добавлены
  const opus = getModelByKey(db, "anthropic", "claude-opus-5-5")!;
  assert.equal(opus.connection, "api_key");
  assert.equal(opus.price_input, 15);
  assert.equal(opus.engine, "claude");
  assert.equal(opus.name, "Opus");
  const customModel = getModelByKey(db, "openai", "gpt-x")!;
  assert.deepEqual([customModel.engine, customModel.name, customModel.tier], ["codex", "gpt-x", null]);
  assert.equal(listModels(db).length, 14);
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM models WHERE engine = 'antigravity'").get() as { n: number }).n), 5);
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM models WHERE engine = 'qwen'").get() as { n: number }).n), 3);

  // runs & usage
  const runs = listRuns(db, { projectId: 1 });
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.task_id, "SPR-1-SERVER-OLD");
  assert.ok(!("agent_id" in runs[0]!));
  const rawRun = db.prepare("SELECT agent_id, pid, engine_session_id, complexity FROM runs WHERE id = 1").get() as Record<string, unknown>;
  assert.deepEqual({ ...rawRun }, { agent_id: null, pid: null, engine_session_id: null, complexity: null });
  const rawUsage = db.prepare("SELECT cost_usd, cost_source FROM usage WHERE run_id = 1").get() as Record<string, unknown>;
  assert.deepEqual({ ...rawUsage }, { cost_usd: 0.5, cost_source: "engine" });

  // ключевые таблицы всех последующих миграций
  assertHas(tables(db), [
    "audit_log",
    "autopilot_actions",
    "chat_links",
    "chat_messages",
    "chat_roles",
    "chats",
    "kb_links",
    "kb_links_indexed",
    "kb_pages",
    "kb_proposals",
    "kb_questions",
    "kb_versions",
    "launch_tasks",
    "launches",
    "lens_rounds",
    "limit_snapshots",
    "mcp_keys",
    "mcp_requests",
    "orchestra_builds",
    "orchestra_messages",
    "orchestra_roles",
    "orchestras",
    "pair_sessions",
    "plan_kb_fill",
    "plans",
    "project_autopilot",
    "project_chat_settings",
    "project_members",
    "proposal_votes",
    "proposals",
    "push_subscriptions",
    "role_models",
    "roles",
    "room_members",
    "room_messages",
    "rooms",
    "runner_exits",
    "task_questions",
    "task_ratings",
    "topic_links",
    "topic_status_log",
    "topics",
    "usage_reconcile",
    "users",
  ]);
  assertHas(columns(db, "tasks"), ["parent_id", "plan_id", "estimate_min", "topic_id", "kind", "assignee_user_id", "closed_by", "card_gaps"]);
});

test("обновление с версии 9 (планы и БЗ) до последней: пересборки plans и kb_proposals сохраняют все ссылки", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 9));

  db.prepare("INSERT INTO projects (name, path, created) VALUES ('old', '/old', ?)").run(T0);
  db.prepare("INSERT INTO runs (project_id, task_id, agent, role, engine, started, status) VALUES (1, NULL, 'lead', 'lead', 'claude', ?, 'ok')").run(S0);
  db.prepare(
    `INSERT INTO plans (id, project_id, goal, kind, status, engine, model, max_turns, run_id, summary, file_errors, created, updated)
     VALUES (7, 1, 'Старый план. Подробности', 'tasks', 'approved', 'claude', 'claude-opus-5-5', 50, 1, 'итог', '[{"file":"a.md","text":"err"}]', ?, ?)`,
  ).run(S0, S0);
  db.prepare(
    `INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, plan_id, body, created, updated)
     VALUES (1, 'SPR-1-A-X', 'Задача плана', 1, 'A', 'P1', 'new', 'task/SPR-1-A-X', 7, 'По [[Архитектура]]', ?, ?)`,
  ).run(T0, T0);
  const dec = Number(
    db
      .prepare(
        "INSERT INTO kb_pages (project_id, kind, title, body, updated_by, updated_by_kind, created, updated) VALUES (1, 'free', 'Решения', '', 'owner', 'owner', ?, ?)",
      )
      .run(S0, S0).lastInsertRowid,
  );
  const arch = Number(
    db
      .prepare(
        "INSERT INTO kb_pages (project_id, kind, title, body, updated_by, updated_by_kind, created, updated) VALUES (1, 'free', 'Архитектура', 'См. [[Решения]] и [[SPR-1-A-X]].', 'owner', 'owner', ?, ?)",
      )
      .run(S0, S0).lastInsertRowid,
  );
  db.prepare(
    "INSERT INTO kb_proposals (id, project_id, plan_id, page_id, file, title, kind, body, base_version, status, created) VALUES (5, 1, 7, ?, 'kb/a.md', 'Архитектура', 'free', 'новое', 1, 'accepted', ?)",
  ).run(arch, S0);
  db.prepare("INSERT INTO kb_questions (project_id, plan_id, text, asked_by, created) VALUES (1, 7, 'вопрос?', 'lead', ?)").run(S0);

  assert.deepEqual(migrate(db), { from: 9, to: LATEST });
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

  // временные таблицы пересборок 17 и 40 удалены
  const temp = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'm17_%' OR name LIKE 'm40_%' OR name LIKE 'plans_v%')").all();
  assert.deepEqual(temp, []);

  const plan = getPlan(db, 7)!;
  assert.equal(plan.goal, "Старый план. Подробности");
  assert.equal(plan.title, "Старый план");
  assert.equal(plan.kind, "tasks");
  assert.equal(plan.run_id, 1);
  assert.deepEqual(plan.file_errors, [{ file: "a.md", text: "err" }]);
  assert.equal((db.prepare("SELECT parallel, approved_at, swarm_finished FROM plans WHERE id = 7").get() as { parallel: number }).parallel, 1);

  assert.equal(getTask(db, 1, "SPR-1-A-X")!.plan_id, 7);
  const prop = db.prepare("SELECT plan_id, page_id, task_id, role, sources, status FROM kb_proposals WHERE id = 5").get() as Record<string, unknown>;
  assert.deepEqual({ ...prop }, { plan_id: 7, page_id: arch, task_id: null, role: null, sources: "[]", status: "accepted" });
  assert.equal((db.prepare("SELECT plan_id FROM kb_questions").get() as { plan_id: number }).plan_id, 7);

  const page = getPage(db, arch)!;
  assert.equal(page.role, null);
  assert.deepEqual(page.sources, []);
  assert.equal((db.prepare("SELECT stale_by FROM kb_pages WHERE id = ?").get(arch) as { stale_by: unknown }).stale_by, null);

  // старые страницы и задачи разбираются в kb_links при первом обращении
  assert.equal(ensureLinks(db, 1), true);
  assert.equal(ensureLinks(db, 1), false);
  const links = db.prepare("SELECT from_kind, from_id, to_kind, to_id FROM kb_links ORDER BY id").all().map((r) => ({ ...r }));
  assert.deepEqual(links, [
    { from_kind: "page", from_id: String(arch), to_kind: "page", to_id: String(dec) },
    { from_kind: "page", from_id: String(arch), to_kind: "task", to_id: "SPR-1-A-X" },
    { from_kind: "task", from_id: "SPR-1-A-X", to_kind: "page", to_id: String(arch) },
  ]);
});

test("обновление с конца старых миграций (v46) через все файловые: оркестр и уведомления целы, новые таблицы готовы", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS, []);
  db.exec("DROP TABLE schema_migrations");

  db.prepare("INSERT INTO projects (name, path, created) VALUES ('old', '/old', ?)").run(T0);
  db.prepare(
    `INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, created, updated)
     VALUES (1, 'SPR-1-SERVER-OLD', 'Старая', 1, 'SERVER', 'P1', 'done', 'task/SPR-1-SERVER-OLD', ?, ?)`,
  ).run(T0, T0);
  db.prepare("INSERT INTO orchestras (project_id, goal, status, created, updated) VALUES (1, 'Старый оркестр', 'running', ?, ?)").run(S0, S0);
  db.prepare("INSERT INTO orchestra_builds (orchestra_id, number, status, summary, created, updated) VALUES (1, 1, 'running', 'Итог', ?, ?)").run(S0, S0);
  db.prepare(
    `INSERT INTO orchestra_messages (build_id, author, "to", kind, text, blocking, round, created)
     VALUES (1, 'owner', '[]', 'message', 'Привет', 0, 0, ?)`,
  ).run(S0);
  db.prepare(
    "INSERT INTO notifications (id, kind, project_id, task_id, title, text, url, time, read, channels) VALUES (7, 'ready_to_accept', 1, 'SPR-1-SERVER-OLD', 'Готово', 'текст', '/p/1', ?, 1, '[\"app\"]')",
  ).run(S0);

  assert.deepEqual(migrate(db), { from: LATEST, to: LATEST });
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);
  assert.deepEqual(appliedFileMigrations(db), FILE_MIGRATIONS.map((f) => f.name));
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

  assert.equal(getProject(db, 1)!.preview, null);
  assert.equal(getOrchestra(db, 1)!.kind, "build");
  assert.equal(getOrchestra(db, 1)!.source_id, null);
  assert.equal(getOrchestra(db, 1)!.report, "");
  assert.equal(getOrchestraBuild(db, 1)!.summary, "Итог");
  assert.equal(listOrchestraMessages(db, 1)[0]!.task_id, null);

  // notifications пережила пересборку под room_digest, старый id сохранён, новый вид вставляется
  assert.ok(!tables(db).includes("notifications_new"));
  const added = insertNotification(db, { kind: "room_digest", project_id: 1, title: "Сводка", text: "x", url: "/p/1/room", time: S0, channels: ["app"] });
  assert.equal(added.id, 8);
  assert.deepEqual(listNotifications(db).items.map((n) => [n.id, n.kind]), [[8, "room_digest"], [7, "ready_to_accept"]]);

  assert.deepEqual(listMcpKeys(db), []);
  assert.deepEqual(listPairSessions(db), []);
});
