import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, CreateTaskSchema, GRAPH_NODE_KINDS, ProjectGraphFullSchema } from "@sheberhana/shared";
import type { GraphQuery, ProjectGraphFull } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { projectGraph, scopeDir } from "../src/kb/graph.ts";

// SPR-42-SERVER-GRAPH_RELATIONS: хабы и рёбра связей из базы.

const NOW = "2026-12-01 10:00:00";
const ALL: GraphQuery = { kinds: [...GRAPH_NODE_KINDS], orphans: false };

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-12-01 10:00");
  const board = createBoard({ db, bus: new EventBus(), now: () => "2026-12-01 10:00" });
  const task = (id: string, extra: Record<string, unknown> = {}) => board.create(p.id, CreateTaskSchema.parse({ id, title: id, ...extra }));
  return { db, pid: p.id, board, task };
}

const edgesOf = (g: ProjectGraphFull, kind: string) =>
  g.edges
    .filter((e) => e.kind === kind)
    .map((e) => `${e.from} → ${e.to}`)
    .sort();
const node = (g: ProjectGraphFull, key: string) => g.nodes.find((n) => n.key === key);

function roadmapItem(db: DatabaseSync, pid: number, kind: "version" | "milestone", title: string, parent: number | null, key = ""): number {
  const r = db
    .prepare(`INSERT INTO roadmap_items (project_id, parent_id, kind, key, title, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`)
    .get(pid, parent, kind, key, title, NOW, NOW);
  return Number(r!.id);
}

function plan(db: DatabaseSync, pid: number, title: string, goal = "Цель плана", kind = "tasks"): number {
  const r = db
    .prepare(
      `INSERT INTO plans (project_id, goal, status, engine, max_turns, created, updated, kind, title) VALUES (?, ?, 'approved', 'claude', 10, ?, ?, ?, ?) RETURNING id`,
    )
    .get(pid, goal, NOW, NOW, kind, title);
  return Number(r!.id);
}

function orchestra(db: DatabaseSync, pid: number, kind: "idea" | "build", goal: string, planId: number | null, sourceId: number | null = null): number {
  const r = db
    .prepare(`INSERT INTO orchestras (project_id, goal, kind, plan_id, source_id, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`)
    .get(pid, goal, kind, planId, sourceId, NOW, NOW);
  return Number(r!.id);
}

test("scopeDir: маски, каталог со слешем и файл сворачиваются в каталог; корень — null", () => {
  assert.equal(scopeDir("a/b/*"), "a/b");
  assert.equal(scopeDir("a/b/**"), "a/b");
  assert.equal(scopeDir("a/b/"), "a/b");
  assert.equal(scopeDir("a/b/c.ts"), "a/b");
  assert.equal(scopeDir("app/server/test/kb-graph*"), "app/server/test");
  assert.equal(scopeDir("app/*/src/x.ts"), "app");
  assert.equal(scopeDir("./app/web"), "app/web");
  assert.equal(scopeDir(".github/"), ".github");
  assert.equal(scopeDir("CLAUDE.md"), null);
  assert.equal(scopeDir("**"), null);
  assert.equal(scopeDir("  "), null);
});

test("без hubs и deps — только прежние виды узлов и рёбер, у задачи новые поля заполнены", () => {
  const s = setup();
  s.task("SPR-1-SERVER-A", { scope: ["app/server/src/a.ts"] });
  s.task("SPR-1-SERVER-B", { scope: ["app/server/src/b.ts"], depends_on: ["SPR-1-SERVER-A"] });
  s.db.prepare("UPDATE tasks SET merged = ?, cost = ? WHERE id = ?").run("2026-12-01 12:00", 0.1 + 0.2, "SPR-1-SERVER-A");
  const v = roadmapItem(s.db, s.pid, "version", "Первая", null, "0.1");
  s.db.prepare("INSERT INTO roadmap_tasks (project_id, item_id, task_id) VALUES (?, ?, ?)").run(s.pid, v, "SPR-1-SERVER-A");

  const g = ProjectGraphFullSchema.parse(projectGraph(s.db, s.pid, ALL));
  assert.deepEqual(g, { nodes: [], edges: [] });

  const o = ProjectGraphFullSchema.parse(projectGraph(s.db, s.pid, { ...ALL, orphans: true }));
  assert.deepEqual(o.edges, []);
  assert.deepEqual(o.nodes.map((n) => n.kind), ["task", "task"]);
  const a = node(o, "task:SPR-1-SERVER-A")!;
  assert.equal(a.area, "SERVER");
  assert.equal(a.sprint, 1);
  assert.equal(a.created, "2026-12-01 10:00");
  assert.equal(a.merged, "2026-12-01 12:00");
  assert.equal(a.cost, 0.1 + 0.2);
  assert.equal(a.roadmap_kind, null);
  assert.equal(node(o, "task:SPR-1-SERVER-B")!.merged, null);
});

test("hubs=milestone,file и deps: версия → веха → задачи, каталоги от 2 задач, depends; архивные не попадают", () => {
  const s = setup();
  s.task("SPR-1-SERVER-A", { scope: ["app/server/src/a.ts", "app/server/src/*"] });
  s.task("SPR-1-SERVER-B", { scope: ["app/server/src/**", "app/shared/src/index.ts"], depends_on: ["SPR-1-SERVER-A"] });
  s.task("SPR-1-WEB-C", { scope: ["app/web/src/x.tsx"], depends_on: ["SPR-1-SERVER-B"] });
  s.task("SPR-1-SERVER-OLD", { scope: ["app/web/src/y.tsx", "app/shared/src/"], depends_on: ["SPR-1-SERVER-A"] });
  s.db.prepare("UPDATE tasks SET status = 'old' WHERE id = 'SPR-1-SERVER-OLD'").run();
  const v = roadmapItem(s.db, s.pid, "version", "Первая", null, "0.1");
  const m = roadmapItem(s.db, s.pid, "milestone", "Веха", v);
  const add = s.db.prepare("INSERT INTO roadmap_tasks (project_id, item_id, task_id) VALUES (?, ?, ?)");
  add.run(s.pid, m, "SPR-1-SERVER-A");
  add.run(s.pid, m, "SPR-1-SERVER-B");
  add.run(s.pid, v, "SPR-1-WEB-C");
  add.run(s.pid, m, "SPR-1-SERVER-OLD");

  const g = ProjectGraphFullSchema.parse(projectGraph(s.db, s.pid, { ...ALL, hubs: ["milestone", "file"], deps: true }));
  assert.deepEqual(edgesOf(g, "milestone"), [
    `milestone:${m} → task:SPR-1-SERVER-A`,
    `milestone:${m} → task:SPR-1-SERVER-B`,
    `milestone:${v} → milestone:${m}`,
    `milestone:${v} → task:SPR-1-WEB-C`,
  ].sort());
  assert.deepEqual(edgesOf(g, "depends"), ["task:SPR-1-SERVER-B → task:SPR-1-SERVER-A", "task:SPR-1-WEB-C → task:SPR-1-SERVER-B"]);
  // app/server/src — две задачи; app/shared/src и app/web/src — по одной живой (архивная не считается)
  assert.deepEqual(edgesOf(g, "touches"), ["task:SPR-1-SERVER-A → file:app/server/src", "task:SPR-1-SERVER-B → file:app/server/src"]);
  assert.deepEqual(g.nodes.filter((n) => n.kind === "file").map((n) => n.key), ["file:app/server/src"]);
  assert.equal(node(g, "file:app/web/src"), undefined);
  assert.equal(node(g, "file:app/shared/src"), undefined);
  assert.equal(node(g, "task:SPR-1-SERVER-OLD"), undefined);

  const ver = node(g, `milestone:${v}`)!;
  assert.deepEqual([ver.label, ver.subtitle, ver.roadmap_kind, ver.created, ver.degree], ["Первая", "0.1", "version", NOW, 2]);
  const ms = node(g, `milestone:${m}`)!;
  assert.deepEqual([ms.roadmap_kind, ms.subtitle, ms.degree], ["milestone", null, 3]);
  assert.equal(node(g, "file:app/server/src")!.degree, 2);
  // A: веха, каталог, depends от B
  assert.equal(node(g, "task:SPR-1-SERVER-A")!.degree, 3);

  // deps без хабов: только depends; без deps рёбер depends нет
  const deps = projectGraph(s.db, s.pid, { ...ALL, deps: true });
  assert.deepEqual(new Set(deps.edges.map((e) => e.kind)), new Set(["depends"]));
  assert.deepEqual(edgesOf(projectGraph(s.db, s.pid, { ...ALL, hubs: ["milestone"] }), "depends"), []);
  // kinds без задач: хабы остаются, но рёбер к задачам нет
  const noTasks = projectGraph(s.db, s.pid, { kinds: ["page"], orphans: false, hubs: ["milestone", "file"], deps: true });
  assert.deepEqual(noTasks.edges.map((e) => `${e.kind} ${e.from} → ${e.to}`), [`milestone milestone:${v} → milestone:${m}`]);
});

test("hubs=idea,plan: идея → план → задачи, в том числе через оркестр-продолжение и сборку; без plan идея — сирота", () => {
  const s = setup();
  s.task("SPR-2-SERVER-A");
  s.task("SPR-2-SERVER-B");
  s.task("SPR-2-SERVER-C");
  s.task("SPR-2-SERVER-D");
  const p1 = plan(s.db, s.pid, "План один");
  const p2 = plan(s.db, s.pid, "", "Второй план\nподробности");
  const p3 = plan(s.db, s.pid, "Сам по себе");
  const draft = plan(s.db, s.pid, "Черновик базы", "x", "kb_draft");
  const setPlan = s.db.prepare("UPDATE tasks SET plan_id = ? WHERE id = ?");
  setPlan.run(p1, "SPR-2-SERVER-A");
  setPlan.run(p1, "SPR-2-SERVER-B");
  setPlan.run(p2, "SPR-2-SERVER-C");
  setPlan.run(p3, "SPR-2-SERVER-D");
  const idea = orchestra(s.db, s.pid, "idea", "Идея графа\nдетали", p1);
  const build = orchestra(s.db, s.pid, "build", "Сборка", null, idea);
  s.db.prepare("INSERT INTO orchestra_builds (orchestra_id, number, plan_id, created, updated) VALUES (?, 1, ?, ?, ?)").run(build, p2, NOW, NOW);
  orchestra(s.db, s.pid, "build", "Чужой оркестр", p3);

  const g = ProjectGraphFullSchema.parse(projectGraph(s.db, s.pid, { ...ALL, hubs: ["idea", "plan"] }));
  assert.deepEqual(edgesOf(g, "idea"), [`idea:${idea} → plan:${p1}`, `idea:${idea} → plan:${p2}`]);
  assert.deepEqual(edgesOf(g, "plan"), [
    `plan:${p1} → task:SPR-2-SERVER-A`,
    `plan:${p1} → task:SPR-2-SERVER-B`,
    `plan:${p2} → task:SPR-2-SERVER-C`,
    `plan:${p3} → task:SPR-2-SERVER-D`,
  ]);
  assert.deepEqual(g.nodes.filter((n) => n.kind === "idea").map((n) => [n.key, n.label, n.created]), [[`idea:${idea}`, "Идея графа", NOW]]);
  assert.equal(node(g, `plan:${p2}`)!.label, "Второй план");
  assert.equal(node(g, `plan:${p1}`)!.created, NOW);
  assert.equal(node(g, `plan:${draft}`), undefined);

  const ideaOnly = projectGraph(s.db, s.pid, { ...ALL, hubs: ["idea"], orphans: true });
  assert.deepEqual(ideaOnly.edges, []);
  assert.equal(node(ideaOnly, `idea:${idea}`)!.degree, 0);
});

test("hubs=sprint,area: хаб → задача", () => {
  const s = setup();
  s.task("SPR-3-SERVER-A");
  s.task("SPR-3-WEB-B");
  s.task("SPR-4-WEB-C");
  const g = ProjectGraphFullSchema.parse(projectGraph(s.db, s.pid, { ...ALL, hubs: ["sprint", "area"] }));
  assert.deepEqual(edgesOf(g, "in_sprint"), ["sprint:3 → task:SPR-3-SERVER-A", "sprint:3 → task:SPR-3-WEB-B", "sprint:4 → task:SPR-4-WEB-C"]);
  assert.deepEqual(edgesOf(g, "in_area"), ["area:SERVER → task:SPR-3-SERVER-A", "area:WEB → task:SPR-3-WEB-B", "area:WEB → task:SPR-4-WEB-C"]);
  const sp = node(g, "sprint:3")!;
  assert.deepEqual([sp.label, sp.sprint, sp.area, sp.degree], ["Спринт 3", 3, null, 2]);
  assert.deepEqual([node(g, "area:WEB")!.label, node(g, "area:WEB")!.area], ["WEB", "WEB"]);
});

test("число SQL-запросов не зависит от числа задач", () => {
  const all: GraphQuery = { ...ALL, hubs: ["idea", "plan", "milestone", "file", "sprint", "area"], deps: true };
  const count = (n: number) => {
    const s = setup();
    const p = plan(s.db, s.pid, "План");
    const v = roadmapItem(s.db, s.pid, "version", "В", null, "1.0");
    orchestra(s.db, s.pid, "idea", "Идея", p);
    for (let i = 0; i < n; i++) {
      const id = `SPR-${1 + (i % 3)}-SERVER-T${i}`;
      s.task(id, { scope: [`app/m${i % 4}/x.ts`], depends_on: i > 0 ? [`SPR-${1 + ((i - 1) % 3)}-SERVER-T${i - 1}`] : [] });
      s.db.prepare("UPDATE tasks SET plan_id = ? WHERE id = ?").run(p, id);
      s.db.prepare("INSERT INTO roadmap_tasks (project_id, item_id, task_id) VALUES (?, ?, ?)").run(s.pid, v, id);
    }
    projectGraph(s.db, s.pid, all); // первый вызов строит индекс ссылок
    let calls = 0;
    const counted = new Proxy(s.db, {
      get(target, prop) {
        const v = Reflect.get(target, prop) as unknown;
        if (prop === "prepare" || prop === "exec") calls++;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const g = projectGraph(counted, s.pid, all);
    assert.equal(g.nodes.filter((x) => x.kind === "task").length, n);
    return calls;
  };
  const small = count(3);
  assert.ok(small > 0);
  assert.equal(count(30), small);
});
