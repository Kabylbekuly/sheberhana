import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema } from "@sheberhana/shared";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { LATEST_SCHEMA_VERSION, migrate, openDb, schemaVersion } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent } from "../src/db/agents.ts";
import { insertPlan } from "../src/db/plans.ts";
import { insertRun } from "../src/db/runs.ts";
import { getTask } from "../src/db/tasks.ts";
import { getSetting } from "../src/db/settings.ts";
import { DbError } from "../src/db/tx.ts";
import {
  copyOrchestraRoles,
  createOrchestraBuild,
  deleteOrchestraRole,
  deleteOrchestraRoleByKey,
  getOrchestra,
  getOrchestraBuild,
  getOrchestraMessage,
  getOrchestraRole,
  getOrchestraRoleByKey,
  findBuildByPlan,
  insertOrchestra,
  insertOrchestraMessage,
  insertOrchestraRole,
  latestOrchestraBuild,
  listOrchestraBuilds,
  listOrchestraMessages,
  listOrchestraMessagesAfter,
  listOrchestraRoles,
  listOrchestras,
  updateOrchestra,
  updateOrchestraBuild,
  updateOrchestraRole,
} from "../src/db/orchestra.ts";

const T0 = "2026-11-27 03:00";
const S0 = "2026-11-27 03:00:00";
const S1 = "2026-11-27 03:05:00";
const S2 = "2026-11-27 03:10:00";

test("миграция 33 с 32: старый оркестр build, источник nullable и ON DELETE SET NULL", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 32));
  db.prepare("INSERT INTO projects (name, path, created) VALUES ('old', '/old', ?)").run(T0);
  db.prepare("INSERT INTO orchestras (project_id, goal, status, created, updated) VALUES (1, 'old', 'running', ?, ?)").run(S0, S0);
  assert.deepEqual(migrate(db), { from: 32, to: MIGRATIONS.length });
  assert.equal(getOrchestra(db, 1)!.kind, "build");
  assert.equal(getOrchestra(db, 1)!.source_id, null);
  const next = insertOrchestra(db, { project_id: 1, goal: "next", source_id: 1, created: S0 });
  assert.equal(next.orchestra.source_id, 1);
  assert.throws(() => db.prepare("UPDATE orchestras SET kind = 'other' WHERE id = 1").run());
  db.prepare("DELETE FROM orchestras WHERE id = 1").run();
  assert.equal(getOrchestra(db, next.orchestra.id)!.source_id, null);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  db.close();
});

function setup(): { db: DatabaseSync; pid: number; pid2: number } {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), T0).id;
  return { db, pid, pid2 };
}

function count(db: DatabaseSync, table: string): number {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);
}

function assertHas(actual: unknown[],expected: string[]): void {
  for (const e of expected) assert.ok(actual.includes(e), `нет «${e}» среди ${actual.join(", ")}`);
}

function columns(db: DatabaseSync, table: string): string[] {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name));
}

test("миграция 29 orchestra: таблицы, колонки, индексы, PRAGMA user_version и нетронутый plans", () => {
  const v29 = MIGRATIONS.findIndex((m) => m.name === "orchestra");
  assert.equal(v29, 28);
  assert.equal(MIGRATIONS[v29]!.version, 29);

  const db = openDb(":memory:");
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestra%' ORDER BY name")
    .all()
    .map((r) => r.name);
  assertHas(tables, ["orchestra_builds", "orchestra_messages", "orchestra_roles", "orchestras"]);

  assertHas(columns(db,"orchestras"), [
    "id",
    "project_id",
    "goal",
    "status",
    "autopilot",
    "autopilot_swarm",
    "max_rounds",
    "max_cost",
    "plan_id",
    "main_task_id",
    "created",
    "updated",
    "report",
    "kind",
    "source_id",
  ]);
  assertHas(columns(db,"orchestra_builds"), [
    "id",
    "orchestra_id",
    "number",
    "status",
    "summary",
    "created",
    "updated",
    "spec",
    "contract",
    "plan_id",
  ]);
  assertHas(columns(db,"orchestra_roles"), [
    "id",
    "build_id",
    "key",
    "title",
    "rights",
    "instruction",
    "agent_id",
    "phase",
    "knowledge",
    "from_role",
  ]);
  assertHas(columns(db,"orchestra_messages"), [
    "id",
    "build_id",
    "author",
    "to",
    "kind",
    "text",
    "reply_to",
    "blocking",
    "round",
    "run_id",
    "created",
    "task_id",
  ]);

  const idx = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('orchestras_project','orchestra_messages_build') ORDER BY name",
    )
    .all()
    .map((r) => r.name);
  assertHas(idx, ["orchestra_messages_build", "orchestras_project"]);

  // plans не менялся
  assertHas(columns(db,"plans"), [
    "id",
    "project_id",
    "goal",
    "status",
    "engine",
    "model",
    "max_turns",
    "run_id",
    "summary",
    "questions",
    "error",
    "file_errors",
    "created",
    "updated",
    "kind",
    "parallel",
    "approved_at",
    "swarm_finished",
    "title",
  ]);
  db.close();
});

test("миграция с версии 28 на последнюю проходит без потери данных", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 28));
  assert.equal(schemaVersion(db), 28);

  db.prepare("INSERT INTO projects (name, path, created) VALUES ('old', '/old', ?)").run(T0);
  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('custom', 'val', ?)").run(S0);
  db.prepare(
    `INSERT INTO plans (project_id, goal, title, kind, status, engine, max_turns, created, updated)
     VALUES (1, 'Старый план', 'Старый план', 'tasks', 'ready', 'claude', 50, ?, ?)`,
  ).run(S0, S0);
  db.prepare(
    `INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, plan_id, created, updated)
     VALUES (1, 'SPR-1-SERVER-OLD', 'Старая задача', 1, 'SERVER', 'P1', 'new', 'task/SPR-1-SERVER-OLD', 1, ?, ?)`,
  ).run(T0, T0);

  const plansBefore = db.prepare("SELECT * FROM plans ORDER BY id").all().map((r) => ({ ...r }));
  assert.deepEqual(migrate(db), { from: 28, to: MIGRATIONS.length });
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);

  assert.equal(getSetting(db, "custom"), "val");
  assert.equal(getTask(db, 1, "SPR-1-SERVER-OLD")!.title, "Старая задача");
  assert.deepEqual(
    db.prepare("SELECT * FROM plans ORDER BY id").all().map((r) => ({ ...r })),
    plansBefore,
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

  // после миграции оркестр работает штатно
  const created = insertOrchestra(db, { project_id: 1, goal: "Новая цель", created: S1 });
  assert.equal(created.orchestra.id, 1);
  assert.equal(created.build.number, 1);
  db.close();
});

test("insertOrchestra создаёт оркестр со сборкой №1; get / list / update", () => {
  const { db, pid, pid2 } = setup();

  const { orchestra, build } = insertOrchestra(db, {
    project_id: pid,
    goal: "Сделать оркестр",
    created: S0,
  });
  assert.deepEqual(orchestra, {
    kind: "build",
    source_id: null,
    id: orchestra.id,
    project_id: pid,
    goal: "Сделать оркестр",
    status: "running",
    autopilot: false,
    autopilot_swarm: false,
    max_rounds: 12,
    max_cost: 5,
    plan_id: null,
    main_task_id: null,
    report: "",
    created: S0,
    updated: S0,
  });
  assert.deepEqual(build, {
    id: build.id,
    orchestra_id: orchestra.id,
    number: 1,
    status: "running",
    summary: "",
    spec: "",
    contract: "",
    plan_id: null,
    created: S0,
    updated: S0,
  });

  assert.deepEqual(getOrchestra(db, orchestra.id), orchestra);
  assert.equal(getOrchestra(db, 999), undefined);
  assert.deepEqual(getOrchestraBuild(db, build.id), build);
  assert.equal(getOrchestraBuild(db, 999), undefined);
  assert.deepEqual(listOrchestraBuilds(db, orchestra.id), [build]);
  assert.deepEqual(latestOrchestraBuild(db, orchestra.id), build);

  const plan = insertPlan(db, { project_id: pid, goal: "План оркестра", engine: "claude", max_turns: 50, created: S0 });
  const updated = updateOrchestra(db, orchestra.id, {
    goal: "Уточнённая цель",
    status: "swarm",
    autopilot: true,
    autopilot_swarm: true,
    max_rounds: 20,
    max_cost: 12.5,
    plan_id: plan.id,
    main_task_id: "SPR-27-SERVER-MAIN",
    updated: S1,
  });
  assert.deepEqual(updated, {
    ...orchestra,
    goal: "Уточнённая цель",
    status: "swarm",
    autopilot: true,
    autopilot_swarm: true,
    max_rounds: 20,
    max_cost: 12.5,
    plan_id: plan.id,
    main_task_id: "SPR-27-SERVER-MAIN",
    updated: S1,
  });

  // сброс plan_id и main_task_id в null
  const cleared = updateOrchestra(db, orchestra.id, {
    plan_id: null,
    main_task_id: null,
    autopilot: false,
    updated: S2,
  });
  assert.equal(cleared.plan_id, null);
  assert.equal(cleared.main_task_id, null);
  assert.equal(cleared.autopilot, false);
  assert.equal(cleared.autopilot_swarm, true);
  assert.throws(() => updateOrchestra(db, 999, { updated: S2 }), /не найден/);

  // список по проекту (от новых к старым)
  const second = insertOrchestra(db, {
    project_id: pid,
    goal: "Второй оркестр",
    autopilot: true,
    max_rounds: 5,
    max_cost: 2.5,
    created: S1,
  });
  const other = insertOrchestra(db, { project_id: pid2, goal: "Чужой оркестр", created: S1 });
  assert.deepEqual(
    listOrchestras(db, pid).map((o) => o.id),
    [second.orchestra.id, orchestra.id],
  );
  assert.deepEqual(
    listOrchestras(db, pid2).map((o) => o.id),
    [other.orchestra.id],
  );
  assert.equal(second.orchestra.autopilot, true);
  assert.equal(second.orchestra.max_rounds, 5);
  assert.equal(second.orchestra.max_cost, 2.5);

  // откат транзакции при ошибке FK
  assert.throws(() => insertOrchestra(db, { project_id: 999, goal: "x", created: S0 }), /FOREIGN KEY/);
  assert.equal(count(db, "orchestras"), 3);
  assert.equal(count(db, "orchestra_builds"), 3);
  db.close();
});

test("роли сборки: добавить, получить, обновить, удалить; уникальность build_id + key", () => {
  const { db, pid } = setup();
  const agent = insertAgent(db, {
    name: "backend-dev", role: "worker", engine: "claude", model: "claude-sonnet-5-5", allowed_commands: [],
  });
  const { build } = insertOrchestra(db, { project_id: pid, goal: "Цель", created: S0 });

  const r1 = insertOrchestraRole(db, {
    build_id: build.id,
    key: "cto",
    title: "CTO",
    rights: "lead",
    instruction: "Отвечай за архитектуру",
    phase: "need",
    knowledge: ["docs/PLAN.md"],
    from_role: "cto",
  });
  assert.deepEqual(r1, {
    id: r1.id,
    build_id: build.id,
    key: "cto",
    title: "CTO",
    rights: "lead",
    instruction: "Отвечай за архитектуру",
    agent_id: null,
    phase: "need",
    knowledge: ["docs/PLAN.md"],
    from_role: "cto",
  });

  const r2 = insertOrchestraRole(db, {
    build_id: build.id,
    key: "backend",
    title: "Бэкенд",
    rights: "worker",
    agent_id: agent.id,
    phase: "build",
  });
  assert.equal(r2.instruction, "");
  assert.deepEqual(r2.knowledge, []);
  assert.equal(r2.from_role, null);
  assert.equal(r2.agent_id, agent.id);

  assert.deepEqual(getOrchestraRole(db, r1.id), r1);
  assert.deepEqual(getOrchestraRoleByKey(db, build.id, "backend"), r2);
  assert.equal(getOrchestraRoleByKey(db, build.id, "missing"), undefined);
  assert.deepEqual(
    listOrchestraRoles(db, build.id).map((r) => r.key),
    ["cto", "backend"],
  );

  // дубликат ключа в той же сборке — конфликт
  assert.throws(
    () =>
      insertOrchestraRole(db, {
        build_id: build.id,
        key: "backend",
        title: "Другой бэкенд",
        rights: "worker",
        phase: "build",
      }),
    (err: unknown) => err instanceof DbError && err.code === "conflict",
  );

  // обновление роли
  const upd = updateOrchestraRole(db, r2.id, {
    title: "Бэкенд-разработчик",
    rights: "reviewer",
    instruction: "Проверяй схему",
    agent_id: null,
    phase: "review",
    knowledge: ["app/server/src/db/migrations.ts", "app/shared/src/orchestra.ts"],
    from_role: "backend",
  })!;
  assert.deepEqual(upd, {
    ...r2,
    title: "Бэкенд-разработчик",
    rights: "reviewer",
    instruction: "Проверяй схему",
    agent_id: null,
    phase: "review",
    knowledge: ["app/server/src/db/migrations.ts", "app/shared/src/orchestra.ts"],
    from_role: "backend",
  });
  assert.equal(updateOrchestraRole(db, 999, { title: "Нет" }), undefined);

  // удаление по id и по ключу
  assert.equal(deleteOrchestraRole(db, r1.id), true);
  assert.equal(deleteOrchestraRole(db, r1.id), false);
  assert.equal(deleteOrchestraRoleByKey(db, build.id, "backend"), true);
  assert.equal(deleteOrchestraRoleByKey(db, build.id, "backend"), false);
  assert.deepEqual(listOrchestraRoles(db, build.id), []);
  db.close();
});

test("пересборка чата: номер +1, прежняя сборка -> rebuilt, копирование ролей", () => {
  const { db, pid } = setup();
  const agent = insertAgent(db, { name: "qa-dev", role: "reviewer", engine: "claude", allowed_commands: [] });
  const { orchestra, build: b1 } = insertOrchestra(db, { project_id: pid, goal: "Цель", created: S0 });

  updateOrchestraBuild(db, b1.id, { status: "summary", summary: "Итог 1", updated: S0 });
  insertOrchestraRole(db, {
    build_id: b1.id,
    key: "product",
    title: "Продакт",
    rights: "lead",
    instruction: "Держи требования",
    phase: "need",
    knowledge: ["kb:1"],
    from_role: "product",
  });
  insertOrchestraRole(db, {
    build_id: b1.id,
    key: "qa-lead",
    title: "QA-лид",
    rights: "reviewer",
    instruction: "Проверяй критерии",
    agent_id: agent.id,
    phase: "review",
    knowledge: ["docs/PLAN.md", "tests"],
    from_role: "qa-lead",
  });

  // пересборка по умолчанию копирует роли
  const b2 = createOrchestraBuild(db, orchestra.id, S1);
  assert.equal(b2.number, 2);
  assert.equal(b2.status, "running");
  assert.equal(b2.summary, "");
  assert.equal(b2.created, S1);

  const b1After = getOrchestraBuild(db, b1.id)!;
  assert.equal(b1After.status, "rebuilt");
  assert.equal(b1After.summary, "Итог 1");
  assert.equal(b1After.updated, S1);

  const b1Roles = listOrchestraRoles(db, b1.id);
  const b2Roles = listOrchestraRoles(db, b2.id);
  assert.equal(b2Roles.length, 2);
  assert.deepEqual(
    b2Roles.map(({ id: _id, build_id: _bid, ...rest }) => rest),
    b1Roles.map(({ id: _id, build_id: _bid, ...rest }) => rest),
  );
  assert.notEqual(b2Roles[0]!.id, b1Roles[0]!.id);

  // изменение роли в сборке 2 не трогает сборку 1
  updateOrchestraRole(db, b2Roles[0]!.id, { instruction: "Новая инструкция" });
  assert.equal(getOrchestraRole(db, b1Roles[0]!.id)!.instruction, "Держи требования");

  // пересборка без копирования + ручное copyOrchestraRoles
  const b3 = createOrchestraBuild(db, orchestra.id, S2, { copyRoles: false });
  assert.equal(b3.number, 3);
  assert.equal(getOrchestraBuild(db, b2.id)!.status, "rebuilt");
  assert.deepEqual(listOrchestraRoles(db, b3.id), []);
  const copied = copyOrchestraRoles(db, b2.id, b3.id);
  assert.equal(copied.length, 2);
  assert.equal(copied[0]!.instruction, "Новая инструкция");

  assert.deepEqual(
    listOrchestraBuilds(db, orchestra.id).map((b) => [b.number, b.status]),
    [
      [1, "rebuilt"],
      [2, "rebuilt"],
      [3, "running"],
    ],
  );
  assert.equal(latestOrchestraBuild(db, orchestra.id)!.id, b3.id);

  // уникальность orchestra_id + number в БД
  assert.throws(
    () =>
      db
        .prepare("INSERT INTO orchestra_builds (orchestra_id, number, status, created, updated) VALUES (?, 1, 'running', ?, ?)")
        .run(orchestra.id, S2, S2),
    /UNIQUE/,
  );
  assert.throws(() => createOrchestraBuild(db, 999, S2), /не найден/);
  assert.throws(() => updateOrchestraBuild(db, 999, { updated: S2 }), /не найдена/);
  db.close();
});

test("сообщения сборки: добавление, порядок, догрузка после id, изоляция сборок", () => {
  const { db, pid } = setup();
  const run = insertRun(db, {
    project_id: pid,
    task_id: null,
    agent: "cto",
    role: "lead",
    engine: "claude",
    started: S0,
  });
  const { orchestra, build: b1 } = insertOrchestra(db, { project_id: pid, goal: "Цель", created: S0 });

  const m1 = insertOrchestraMessage(db, {
    build_id: b1.id,
    author: "orchestrator",
    kind: "system",
    text: "Сборка №1 открыта",
    created: S0,
  });
  const m2 = insertOrchestraMessage(db, {
    build_id: b1.id,
    author: "cto",
    to: ["backend", "qa-lead"],
    kind: "question",
    text: "Нужна ли миграция?",
    blocking: true,
    round: 1,
    run_id: run.id,
    created: S0,
  });
  const m3 = insertOrchestraMessage(db, {
    build_id: b1.id,
    author: "owner",
    to: ["cto"],
    kind: "decision",
    text: "Да, миграция 29",
    reply_to: m2.id,
    round: 1,
    created: S1,
  });
  const m4 = insertOrchestraMessage(db, {
    build_id: b1.id,
    author: "backend",
    to: [],
    kind: "task",
    text: "Добавлю таблицы",
    round: 2,
    created: S2,
  });

  assert.deepEqual(getOrchestraMessage(db, m1.id), {
    id: m1.id,
    build_id: b1.id,
    author: "orchestrator",
    to: [],
    kind: "system",
    text: "Сборка №1 открыта",
    reply_to: null,
    blocking: false,
    round: 0,
    run_id: null,
    task_id: null,
    created: S0,
  });
  assert.equal(getOrchestraMessage(db, 999), undefined);
  assert.equal(m2.blocking, true);
  assert.equal(m2.run_id, run.id);
  assert.equal(m3.reply_to, m2.id);

  // в другой сборке сообщения изолированы
  const b2 = createOrchestraBuild(db, orchestra.id, S2);
  const mOther = insertOrchestraMessage(db, {
    build_id: b2.id,
    author: "orchestrator",
    kind: "message",
    text: "Новая сборка",
    created: S2,
  });

  assert.deepEqual(
    listOrchestraMessages(db, b1.id).map((m) => m.id),
    [m1.id, m2.id, m3.id, m4.id],
  );
  assert.deepEqual(
    listOrchestraMessagesAfter(db, b1.id, 0).map((m) => m.id),
    [m1.id, m2.id, m3.id, m4.id],
  );
  assert.deepEqual(
    listOrchestraMessagesAfter(db, b1.id, m2.id).map((m) => m.id),
    [m3.id, m4.id],
  );
  assert.deepEqual(listOrchestraMessagesAfter(db, b1.id, m4.id), []);
  assert.deepEqual(
    listOrchestraMessages(db, b2.id).map((m) => m.id),
    [mOther.id],
  );
  db.close();
});

test("CHECK-ограничения таблиц оркестра", () => {
  const { db, pid } = setup();
  const { orchestra, build } = insertOrchestra(db, { project_id: pid, goal: "Цель", created: S0 });

  assert.throws(() => db.prepare("UPDATE orchestras SET status = 'weird' WHERE id = ?").run(orchestra.id), /CHECK/);
  assert.throws(() => db.prepare("UPDATE orchestras SET autopilot = 2 WHERE id = ?").run(orchestra.id), /CHECK/);
  assert.throws(() => db.prepare("UPDATE orchestras SET max_rounds = 0 WHERE id = ?").run(orchestra.id), /CHECK/);
  assert.throws(() => db.prepare("UPDATE orchestras SET max_rounds = 51 WHERE id = ?").run(orchestra.id), /CHECK/);
  assert.throws(() => db.prepare("UPDATE orchestras SET max_cost = 0 WHERE id = ?").run(orchestra.id), /CHECK/);

  assert.throws(() => db.prepare("UPDATE orchestra_builds SET status = 'done' WHERE id = ?").run(build.id), /CHECK/);
  assert.throws(() => db.prepare("UPDATE orchestra_builds SET number = 0 WHERE id = ?").run(build.id), /CHECK/);

  assert.throws(
    () =>
      db
        .prepare("INSERT INTO orchestra_roles (build_id, key, title, rights, phase) VALUES (?, 'x', 'X', 'boss', 'need')")
        .run(build.id),
    /CHECK/,
  );
  assert.throws(
    () =>
      db
        .prepare("INSERT INTO orchestra_roles (build_id, key, title, rights, phase) VALUES (?, 'x', 'X', 'lead', 'ship')")
        .run(build.id),
    /CHECK/,
  );

  assert.throws(
    () =>
      db
        .prepare(
          "INSERT INTO orchestra_messages (build_id, author, kind, text, created) VALUES (?, 'owner', 'note', 'x', ?)",
        )
        .run(build.id, S0),
    /CHECK/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          "INSERT INTO orchestra_messages (build_id, author, kind, text, blocking, created) VALUES (?, 'owner', 'message', 'x', 2, ?)",
        )
        .run(build.id, S0),
    /CHECK/,
  );
  assert.throws(
    () =>
      db
        .prepare(
          "INSERT INTO orchestra_messages (build_id, author, kind, text, round, created) VALUES (?, 'owner', 'message', 'x', -1, ?)",
        )
        .run(build.id, S0),
    /CHECK/,
  );
  db.close();
});

test("каскадное удаление с проектом и ON DELETE SET NULL для plan_id, agent_id, run_id, reply_to", () => {
  const { db, pid, pid2 } = setup();
  const plan = insertPlan(db, { project_id: pid, goal: "План", engine: "claude", max_turns: 50, created: S0 });
  const agent = insertAgent(db, { name: "dev-a", role: "worker", engine: "claude", allowed_commands: [] });
  const run = insertRun(db, {
    project_id: pid,
    task_id: null,
    agent: "dev-a",
    role: "worker",
    engine: "claude",
    started: S0,
  });

  const { orchestra: o1, build: b1 } = insertOrchestra(db, { project_id: pid, goal: "Проект 1", created: S0 });
  updateOrchestra(db, o1.id, { plan_id: plan.id, updated: S0 });
  const role1 = insertOrchestraRole(db, {
    build_id: b1.id,
    key: "backend",
    title: "Бэкенд",
    rights: "worker",
    agent_id: agent.id,
    phase: "build",
  });
  const msg1 = insertOrchestraMessage(db, {
    build_id: b1.id,
    author: "backend",
    kind: "question",
    text: "Вопрос",
    run_id: run.id,
    created: S0,
  });
  const msg2 = insertOrchestraMessage(db, {
    build_id: b1.id,
    author: "owner",
    kind: "message",
    text: "Ответ",
    reply_to: msg1.id,
    created: S1,
  });

  // второй проект для проверки изоляции
  const { orchestra: o2, build: b2 } = insertOrchestra(db, { project_id: pid2, goal: "Проект 2", created: S0 });
  insertOrchestraRole(db, {
    build_id: b2.id,
    key: "cto",
    title: "CTO",
    rights: "lead",
    phase: "need",
  });
  insertOrchestraMessage(db, {
    build_id: b2.id,
    author: "owner",
    kind: "message",
    text: "Живой проект",
    created: S0,
  });

  // удаление плана -> plan_id = NULL, оркестр остаётся
  db.prepare("DELETE FROM plans WHERE id = ?").run(plan.id);
  assert.equal(getOrchestra(db, o1.id)!.plan_id, null);

  // удаление агента -> agent_id = NULL, роль остаётся
  db.prepare("DELETE FROM agents WHERE id = ?").run(agent.id);
  assert.equal(getOrchestraRole(db, role1.id)!.agent_id, null);

  // удаление запуска -> run_id = NULL, сообщение остаётся
  db.prepare("DELETE FROM runs WHERE id = ?").run(run.id);
  assert.equal(getOrchestraMessage(db, msg1.id)!.run_id, null);

  // удаление сообщения -> reply_to = NULL у ответа
  db.prepare("DELETE FROM orchestra_messages WHERE id = ?").run(msg1.id);
  assert.equal(getOrchestraMessage(db, msg2.id)!.reply_to, null);

  // добавим цепочку reply_to перед каскадным удалением проекта
  const msg3 = insertOrchestraMessage(db, {
    build_id: b1.id,
    author: "owner",
    kind: "message",
    text: "Ещё ответ",
    reply_to: msg2.id,
    created: S2,
  });
  assert.equal(msg3.reply_to, msg2.id);

  // удаление проекта каскадно убирает оркестр, сборки, роли и сообщения этого проекта
  db.prepare("DELETE FROM projects WHERE id = ?").run(pid);
  assert.equal(getOrchestra(db, o1.id), undefined);
  assert.equal(count(db, "orchestras"), 1);
  assert.equal(count(db, "orchestra_builds"), 1);
  assert.equal(count(db, "orchestra_roles"), 1);
  assert.equal(count(db, "orchestra_messages"), 1);
  assert.equal(getOrchestra(db, o2.id)!.goal, "Проект 2");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  db.close();
});

test("миграция 32 orchestra_result: с версии 31 новые колонки со значениями по умолчанию", () => {
  assert.equal(MIGRATIONS[31]!.name, "orchestra_result");
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 31));
  assert.equal(schemaVersion(db), 31);

  db.prepare("INSERT INTO projects (name, path, created) VALUES ('old', '/old', ?)").run(T0);
  // старые данные пишем сырым SQL: функции модуля уже читают новые колонки
  db.prepare(
    `INSERT INTO orchestras (project_id, goal, status, autopilot, autopilot_swarm, max_rounds, max_cost, created, updated)
     VALUES (1, 'Старый оркестр', 'running', 0, 0, 12, 5, ?, ?)`,
  ).run(S0, S0);
  db.prepare("INSERT INTO orchestra_builds (orchestra_id, number, status, summary, created, updated) VALUES (1, 1, 'running', 'Итог', ?, ?)").run(S0, S0);
  db.prepare(
    `INSERT INTO orchestra_messages (build_id, author, "to", kind, text, blocking, round, created)
     VALUES (1, 'owner', '[]', 'message', 'Привет', 0, 0, ?)`,
  ).run(S0);

  assert.deepEqual(migrate(db), { from: 31, to: MIGRATIONS.length });
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);
  assert.equal(getOrchestra(db, 1)!.report, "");
  const build = getOrchestraBuild(db, 1)!;
  assert.equal(build.summary, "Итог");
  assert.equal(build.spec, "");
  assert.equal(build.contract, "");
  assert.equal(build.plan_id, null);
  assert.equal(listOrchestraMessages(db, 1)[0]!.task_id, null);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  db.close();
});

test("updateOrchestraBuild: spec, contract, plan_id; findBuildByPlan; report и task_id", () => {
  const { db, pid } = setup();
  const { orchestra, build } = insertOrchestra(db, { project_id: pid, goal: "Цель", created: S0 });
  const plan = insertPlan(db, { project_id: pid, goal: "План из итога", engine: "claude", max_turns: 50, created: S0 });

  assert.equal(findBuildByPlan(db, plan.id), undefined);
  const upd = updateOrchestraBuild(db, build.id, {
    spec: "# ТЗ",
    contract: "# Контракт",
    plan_id: plan.id,
    updated: S1,
  });
  assert.equal(upd.spec, "# ТЗ");
  assert.equal(upd.contract, "# Контракт");
  assert.equal(upd.plan_id, plan.id);
  assert.equal(upd.status, "running");
  assert.equal(upd.updated, S1);
  assert.deepEqual(findBuildByPlan(db, plan.id), upd);

  // вторая сборка без плана; поиск возвращает именно ту, что с планом
  const b2 = createOrchestraBuild(db, orchestra.id, S2);
  assert.deepEqual([b2.spec, b2.contract, b2.plan_id], ["", "", null]);
  assert.equal(findBuildByPlan(db, plan.id)!.id, build.id);
  assert.equal(findBuildByPlan(db, 999), undefined);

  // сброс плана в null
  assert.equal(updateOrchestraBuild(db, build.id, { plan_id: null, updated: S2 }).plan_id, null);
  assert.equal(findBuildByPlan(db, plan.id), undefined);

  // удаление плана обнуляет plan_id сборки
  updateOrchestraBuild(db, b2.id, { plan_id: plan.id, updated: S2 });
  db.prepare("DELETE FROM plans WHERE id = ?").run(plan.id);
  assert.equal(getOrchestraBuild(db, b2.id)!.plan_id, null);

  // отчёт оркестра
  assert.equal(updateOrchestra(db, orchestra.id, { report: "# Отчёт", updated: S2 }).report, "# Отчёт");

  // task_id сообщения
  const q = insertOrchestraMessage(db, {
    build_id: b2.id,
    author: "backend",
    kind: "question",
    text: "Можно ли так?",
    task_id: "SPR-29-SERVER-X",
    created: S2,
  });
  assert.equal(q.task_id, "SPR-29-SERVER-X");
  db.close();
});
