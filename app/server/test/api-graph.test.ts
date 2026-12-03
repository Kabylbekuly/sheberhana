import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { CreateProjectSchema, CreateTaskSchema, KbLinksSchema, KbPageSchema, KbPageWithLinksSchema, ProjectGraphFullSchema, ProjectGraphSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent } from "../src/db/agents.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerKb } from "../src/api/kb.ts";
import { registerGraph } from "../src/api/graph.ts";

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-11-26 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus, now: () => "2026-11-26 10:00" });
  const app = Fastify();
  registerErrorHandler(app);
  registerKb(app, { db, bus });
  registerGraph(app, { db });
  const base = `/api/projects/${p.id}`;
  const get = (url: string) => app.inject({ method: "GET", url });
  const create = async (title: string, body = "") => {
    const res = await app.inject({ method: "POST", url: `${base}/kb/pages`, payload: { title, body } });
    assert.equal(res.statusCode, 201);
    return KbPageSchema.parse(res.json());
  };
  return { db, p, board, app, base, get, create };
}

test("«Архитектура» со ссылками на «Решения», задачу и агента: три ребра, у «Решений» — обратная ссылка с контекстом", async () => {
  const s = setup();
  const lead = insertAgent(s.db, { name: "lead", role: "lead", engine: "claude", allowed_commands: [] });
  s.board.create(s.p.id, CreateTaskSchema.parse({ id: "SPR-17-SERVER-ADD_ROLES", title: "Роли" }));
  const dec = await s.create("Решения");
  const arch = await s.create(
    "Архитектура",
    "# Архитектура\nСервис следует [[Решения]].\nРоли — [[SPR-17-SERVER-ADD_ROLES]], ведёт [[@lead]].",
  );

  const res = await s.get(`${s.base}/graph`);
  assert.equal(res.statusCode, 200);
  const g = ProjectGraphSchema.parse(res.json());
  const from = `page:${arch.id}`;
  assert.deepEqual(
    g.edges.filter((e) => e.from === from).map((e) => `${e.kind} ${e.to}`).sort(),
    [`link agent:${lead.id}`, `link page:${dec.id}`, "link task:SPR-17-SERVER-ADD_ROLES"].sort(),
  );
  assert.equal(g.edges.length, 3);

  const page = KbPageWithLinksSchema.parse((await s.get(`${s.base}/kb/pages/${dec.id}`)).json());
  assert.equal(page.title, "Решения");
  assert.deepEqual(page.backlinks, [
    { from_kind: "page", from_id: String(arch.id), title: "Архитектура", status: null, context: "Сервис следует [[Решения]]." },
  ]);
  assert.deepEqual(page.links, []);

  const archView = KbPageWithLinksSchema.parse((await s.get(`${s.base}/kb/pages/${arch.id}`)).json());
  assert.deepEqual(
    archView.links.map((l) => [l.kind, l.to_id, l.title, l.status, l.subtitle]),
    [
      ["page", String(dec.id), "Решения", null, null],
      ["task", "SPR-17-SERVER-ADD_ROLES", "Роли", "new", null],
      ["agent", String(lead.id), "lead", null, "lead · claude"],
    ],
  );
});

test("GET tasks/:id/links: исходящие из тела задачи и входящие; чужая или нет — 404", async () => {
  const s = setup();
  const dec = await s.create("Решения", "Делает [[SPR-1-SERVER-A|задача А]].");
  s.board.create(s.p.id, CreateTaskSchema.parse({ id: "SPR-1-SERVER-A", title: "А", body: "## Цель\nПо [[Решения]] и [[Нет страницы]]." }));
  const res = await s.get(`${s.base}/tasks/SPR-1-SERVER-A/links`);
  assert.equal(res.statusCode, 200);
  const l = KbLinksSchema.parse(res.json());
  assert.deepEqual(
    l.links.map((x) => [x.kind, x.target, x.to_id]),
    [
      ["page", "Решения", String(dec.id)],
      ["page", "Нет страницы", null],
    ],
  );
  assert.deepEqual(l.backlinks, [
    { from_kind: "page", from_id: String(dec.id), title: "Решения", status: null, context: "Делает [[SPR-1-SERVER-A|задача А]]." },
  ]);
  assert.equal((await s.get(`${s.base}/tasks/SPR-9-X-NOPE/links`)).statusCode, 404);
  assert.equal((await s.get(`/api/projects/999/tasks/SPR-1-SERVER-A/links`)).statusCode, 404);
});

test("GET graph: kinds и orphans, неизвестный вид — 400, нет проекта — 404", async () => {
  const s = setup();
  const lone = await s.create("Одинокая");
  const a = await s.create("А", "[[Б]] и [[@ghost-agent]]");
  s.board.create(s.p.id, CreateTaskSchema.parse({ id: "SPR-1-A-LONE", title: "Одна" }));

  const def = ProjectGraphSchema.parse((await s.get(`${s.base}/graph`)).json());
  assert.deepEqual(def.nodes.map((n) => n.key).sort(), [`page:${a.id}`, "ghost:agent:@ghost-agent", "ghost:page:б"].sort());

  const orphans = ProjectGraphSchema.parse((await s.get(`${s.base}/graph?orphans=1`)).json());
  assert.ok(orphans.nodes.some((n) => n.key === `page:${lone.id}`));
  assert.ok(orphans.nodes.some((n) => n.key === "task:SPR-1-A-LONE" && n.with_links === false && n.degree === 0));

  const noGhosts = ProjectGraphSchema.parse((await s.get(`${s.base}/graph?kinds=page,task&orphans=true`)).json());
  assert.deepEqual(noGhosts.edges, []);
  assert.deepEqual(noGhosts.nodes.map((n) => n.kind).sort(), ["page", "page", "task"]);

  const bad = await s.get(`${s.base}/graph?kinds=page,people`);
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().message, /people/);
  assert.equal((await s.get(`/api/projects/999/graph`)).statusCode, 404);
});

test("GET graph: hubs=milestone,file&deps=1 — вехи, каталоги и depends; неизвестный хаб и повтор hubs — 400", async () => {
  const s = setup();
  s.board.create(s.p.id, CreateTaskSchema.parse({ id: "SPR-1-SERVER-A", title: "А", scope: ["app/server/src/a.ts"] }));
  s.board.create(s.p.id, CreateTaskSchema.parse({ id: "SPR-1-SERVER-B", title: "Б", scope: ["app/server/src/*"], depends_on: ["SPR-1-SERVER-A"] }));
  const v = Number(
    s.db
      .prepare("INSERT INTO roadmap_items (project_id, kind, key, title, created, updated) VALUES (?, 'version', '0.1', 'Первая', ?, ?) RETURNING id")
      .get(s.p.id, "2026-12-01 10:00:00", "2026-12-01 10:00:00")!.id,
  );
  s.db.prepare("INSERT INTO roadmap_tasks (project_id, item_id, task_id) VALUES (?, ?, 'SPR-1-SERVER-A')").run(s.p.id, v);

  const res = await s.get(`${s.base}/graph?hubs=milestone,file&deps=1`);
  assert.equal(res.statusCode, 200);
  const g = ProjectGraphFullSchema.parse(res.json());
  assert.deepEqual(
    g.edges.map((e) => `${e.kind} ${e.from} ${e.to}`).sort(),
    [
      "depends task:SPR-1-SERVER-B task:SPR-1-SERVER-A",
      `milestone milestone:${v} task:SPR-1-SERVER-A`,
      "touches task:SPR-1-SERVER-A file:app/server/src",
      "touches task:SPR-1-SERVER-B file:app/server/src",
    ].sort(),
  );
  assert.deepEqual(g.nodes.map((n) => n.kind).sort(), ["file", "milestone", "task", "task"]);

  // без новых параметров — прежний ответ: ни ссылок, ни узлов
  assert.deepEqual(ProjectGraphSchema.parse((await s.get(`${s.base}/graph`)).json()), { nodes: [], edges: [] });

  const bad = await s.get(`${s.base}/graph?hubs=milestone,people`);
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().message, /hubs: неизвестный хаб «people»/);
  const twice = await s.get(`${s.base}/graph?hubs=file&hubs=plan`);
  assert.equal(twice.statusCode, 400);
  assert.match(twice.json().message, /hubs: укажите один раз/);
});
