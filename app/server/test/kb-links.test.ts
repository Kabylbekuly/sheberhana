import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema, GRAPH_NODE_KINDS, KB_OWNER } from "@sheberhana/shared";
import type { GraphQuery } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent } from "../src/db/agents.ts";
import { insertPlan } from "../src/db/plans.ts";
import { listLinksFrom, listProjectLinks } from "../src/db/kb.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { createPage, restorePage, revertPage, trashPage, updatePage } from "../src/kb/pages.ts";
import { acceptProposal } from "../src/kb/proposals.ts";
import { insertProposal } from "../src/db/kb.ts";
import { pageLinks, rebuildLinks, taskLinks } from "../src/kb/links.ts";
import { projectGraph } from "../src/kb/graph.ts";

const OWNER = { name: KB_OWNER, kind: "owner" as const };
const T0 = "2026-11-26 10:00";
const ALL: GraphQuery = { kinds: [...GRAPH_NODE_KINDS], orphans: false };

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), T0).id;
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  const page = (title: string, body = "", parent_id: number | null = null, projectId = pid) =>
    createPage(db, projectId, { title, kind: "free", body, parent_id }, OWNER);
  const task = (id: string, body?: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, ...(body !== undefined ? { body } : {}), ...extra }));
  return { db, pid, pid2, board, page, task };
}

const targets = (db: ReturnType<typeof openDb>, pid: number, kind: "page" | "task", id: string) =>
  listLinksFrom(db, pid, kind, id).map((l) => `${l.to_kind}:${l.target}→${l.to_id ?? "∅"}`);

test("ссылки страницы разбираются при создании и при каждой правке тела", () => {
  const { db, pid, page } = setup();
  const dec = page("Решения");
  const a = page("Архитектура", "См. [[решения]] и [[Нет такой]].");
  assert.deepEqual(targets(db, pid, "page", String(a.id)), [`page:решения→${dec.id}`, "page:Нет такой→∅"]);

  updatePage(db, pid, a.id, { body: "Только [[Решения|итог]]." }, OWNER);
  const links = listLinksFrom(db, pid, "page", String(a.id));
  assert.equal(links.length, 1);
  assert.equal(links[0]!.label, "итог");
  assert.equal(links[0]!.to_id, String(dec.id));

  updatePage(db, pid, a.id, { body: "`[[Решения]]` в коде не считается" }, OWNER);
  assert.deepEqual(targets(db, pid, "page", String(a.id)), []);

  // возврат к версии — ссылки как в той версии
  revertPage(db, pid, a.id, 1, OWNER);
  assert.deepEqual(targets(db, pid, "page", String(a.id)), [`page:решения→${dec.id}`, "page:Нет такой→∅"]);
});

test("пустая ссылка «оживает», когда появляется страница с таким заголовком; одинаковые заголовки — меньший id", () => {
  const { db, pid, pid2, page } = setup();
  const a = page("Архитектура", "[[  План работ ]]");
  assert.deepEqual(targets(db, pid, "page", String(a.id)), ["page:План работ→∅"]);
  page("План работ", "", null, pid2); // в чужом проекте — не считается
  assert.deepEqual(targets(db, pid, "page", String(a.id)), ["page:План работ→∅"]);
  const plan = page("план РАБОТ");
  assert.deepEqual(targets(db, pid, "page", String(a.id)), [`page:План работ→${plan.id}`]);
  page("План работ");
  assert.deepEqual(targets(db, pid, "page", String(a.id)), [`page:План работ→${plan.id}`]);
});

test("переименование: старые ссылки становятся пустыми, ссылки на новый заголовок находят страницу", () => {
  const { db, pid, page } = setup();
  const x = page("Старое имя");
  const a = page("А", "[[Старое имя]] и [[Новое имя]]");
  assert.deepEqual(targets(db, pid, "page", String(a.id)), [`page:Старое имя→${x.id}`, "page:Новое имя→∅"]);
  updatePage(db, pid, x.id, { title: "Новое имя" }, OWNER);
  assert.deepEqual(targets(db, pid, "page", String(a.id)), ["page:Старое имя→∅", `page:Новое имя→${x.id}`]);
});

test("корзина: ссылки на страницу и её потомков пустеют, восстановление возвращает; ссылки из страницы в корзине не видны", () => {
  const { db, pid, page } = setup();
  const root = page("Корень");
  const kid = page("Ребёнок", "[[Решения]]", root.id);
  const dec = page("Решения");
  const a = page("А", "[[Корень]] [[Ребёнок]]");
  trashPage(db, pid, root.id, OWNER);
  assert.deepEqual(targets(db, pid, "page", String(a.id)), ["page:Корень→∅", "page:Ребёнок→∅"]);
  assert.deepEqual(pageLinks(db, pid, dec.id).backlinks, [], "ребёнок в корзине — не источник");
  restorePage(db, pid, root.id, OWNER);
  assert.deepEqual(targets(db, pid, "page", String(a.id)), [`page:Корень→${root.id}`, `page:Ребёнок→${kid.id}`]);
  assert.deepEqual(
    pageLinks(db, pid, dec.id).backlinks.map((b) => b.title),
    ["Ребёнок"],
  );
});

test("ссылки из тела задачи: при создании и правке; новая задача оживляет ссылки, удалённые черновики — пустеют", () => {
  const { db, pid, board, page, task } = setup();
  const dec = page("Решения", "Делает [[SPR-2-WEB-PLAN]], пишет [[@lead]].");
  assert.deepEqual(targets(db, pid, "page", String(dec.id)), ["task:SPR-2-WEB-PLAN→∅", "agent:@lead→∅"]);

  task("SPR-1-SERVER-A", "## Цель\nСм. [[Решения]] и [[SPR-1-SERVER-B]].");
  assert.deepEqual(targets(db, pid, "task", "SPR-1-SERVER-A"), [`page:Решения→${dec.id}`, "task:SPR-1-SERVER-B→∅"]);
  task("SPR-1-SERVER-B");
  assert.deepEqual(targets(db, pid, "task", "SPR-1-SERVER-A"), [`page:Решения→${dec.id}`, "task:SPR-1-SERVER-B→SPR-1-SERVER-B"]);

  board.update(pid, "SPR-1-SERVER-A", { body: "Теперь только [[Архитектура]]" });
  assert.deepEqual(targets(db, pid, "task", "SPR-1-SERVER-A"), ["page:Архитектура→∅"]);
  board.update(pid, "SPR-1-SERVER-A", { title: "Без тела — ссылки те же" });
  assert.deepEqual(targets(db, pid, "task", "SPR-1-SERVER-A"), ["page:Архитектура→∅"]);

  const plan = insertPlan(db, { project_id: pid, goal: "цель", engine: "fake", max_turns: 5, created: "2026-11-26 10:00:00" });
  board.create(pid, CreateTaskSchema.parse({ id: "SPR-2-WEB-PLAN", title: "Черновик", body: "[[Решения]]", draft: true }), {
    planId: plan.id,
  });
  assert.deepEqual(targets(db, pid, "page", String(dec.id)), ["task:SPR-2-WEB-PLAN→SPR-2-WEB-PLAN", "agent:@lead→∅"]);
  assert.deepEqual(board.removePlanDrafts(pid, plan.id), ["SPR-2-WEB-PLAN"]);
  assert.deepEqual(targets(db, pid, "page", String(dec.id)), ["task:SPR-2-WEB-PLAN→∅", "agent:@lead→∅"]);
  assert.deepEqual(targets(db, pid, "task", "SPR-2-WEB-PLAN"), []);
});

test("агент находится по имени при чтении; подпись «роль · модель»", () => {
  const { db, pid, page } = setup();
  const a = page("А", "[[@lead]] и [[@nobody]]");
  const roleId = Number(db.prepare("SELECT id FROM roles WHERE key = 'techlead'").get()!.id);
  const lead = insertAgent(db, { name: "lead", role: "lead", engine: "claude", model: "claude-opus-5-5", allowed_commands: [], role_id: roleId });
  const links = pageLinks(db, pid, a.id).links;
  const roleTitle = String(db.prepare("SELECT title FROM roles WHERE id = ?").get(roleId)!.title);
  assert.deepEqual(links[0], {
    kind: "agent",
    target: "@lead",
    label: null,
    to_id: String(lead.id),
    title: "lead",
    status: null,
    subtitle: `${roleTitle} · claude-opus-5-5`,
  });
  assert.equal(links[1]!.to_id, null);
  insertAgent(db, { name: "dev", role: "worker", engine: "codex", allowed_commands: [] });
  updatePage(db, pid, a.id, { body: "[[@dev]]" }, OWNER);
  assert.equal(pageLinks(db, pid, a.id).links[0]!.subtitle, "worker · codex");
});

test("links и backlinks страницы и задачи: цели с заголовком и статусом, контекст до 120 знаков", () => {
  const { db, pid, page, task } = setup();
  task("SPR-17-SERVER-ADD_ROLES", "Роли. См. [[Архитектура]].");
  const dec = page("Решения");
  const arch = page("Архитектура", `Вступление.\nОпираемся на [[Решения]] — так решили.\n${"x".repeat(400)} [[Решения]]`);
  const { links } = pageLinks(db, pid, arch.id);
  assert.deepEqual(links.map((l) => [l.kind, l.title]), [
    ["page", "Решения"],
    ["page", "Решения"],
  ]);
  const back = pageLinks(db, pid, dec.id).backlinks;
  assert.deepEqual(back, [
    { from_kind: "page", from_id: String(arch.id), title: "Архитектура", status: null, context: "Опираемся на [[Решения]] — так решили." },
  ]);
  const archBack = pageLinks(db, pid, arch.id).backlinks;
  assert.deepEqual(archBack, [
    { from_kind: "task", from_id: "SPR-17-SERVER-ADD_ROLES", title: "Задача SPR-17-SERVER-ADD_ROLES", status: "new", context: "Роли. См. [[Архитектура]]." },
  ]);

  updatePage(db, pid, dec.id, { body: "Роли — в [[SPR-17-SERVER-ADD_ROLES|задаче]]." }, OWNER);
  const t = taskLinks(db, pid, "SPR-17-SERVER-ADD_ROLES");
  assert.deepEqual(t.links.map((l) => [l.kind, l.to_id, l.title]), [["page", String(arch.id), "Архитектура"]]);
  assert.deepEqual(t.backlinks.map((b) => [b.from_kind, b.title, b.context]), [["page", "Решения", "Роли — в [[SPR-17-SERVER-ADD_ROLES|задаче]]."]]);
  const out = pageLinks(db, pid, dec.id).links[0]!;
  assert.deepEqual([out.kind, out.label, out.title, out.status], ["task", "задаче", "Задача SPR-17-SERVER-ADD_ROLES", "new"]);
});

test("принятое предложение lead разбирает ссылки новой страницы", () => {
  const { db, pid, page } = setup();
  const dec = page("Решения");
  const plan = insertPlan(db, { project_id: pid, goal: "цель", engine: "fake", max_turns: 5, created: "2026-11-26 10:00:00" });
  const prop = insertProposal(db, {
    project_id: pid,
    plan_id: plan.id,
    page_id: null,
    file: "kb/new.md",
    title: "Новая",
    kind: "free",
    parent_id: null,
    body: "по [[Решения]]",
    base_version: null,
    created: "2026-11-26 10:00:00",
  });
  const res = acceptProposal(db, pid, prop.id);
  assert.deepEqual(targets(db, pid, "page", String(res.page!.id)), [`page:Решения→${dec.id}`]);
});

test("старые данные без разбора: ссылки появляются при первом обращении", () => {
  const { db, pid, page, task } = setup();
  const dec = page("Решения");
  task("SPR-1-A-B", "[[Решения]]");
  // как база до миграции 21: ссылок нет, проект не разобран
  db.prepare("DELETE FROM kb_links").run();
  db.prepare("DELETE FROM kb_links_indexed").run();
  assert.equal(listProjectLinks(db, pid).length, 0);
  assert.deepEqual(pageLinks(db, pid, dec.id).backlinks.map((b) => b.from_id), ["SPR-1-A-B"]);
  rebuildLinks(db, pid);
  assert.equal(listProjectLinks(db, pid).length, 1);
});

test("граф: узлы, рёбра link/parent/subtask, призраки, флаги задач, фильтры kinds и orphans", () => {
  const { db, pid, page, task, board } = setup();
  insertAgent(db, { name: "lead", role: "lead", engine: "claude", allowed_commands: [] });
  task("SPR-17-SERVER-ADD_ROLES", "без ссылок");
  task("SPR-17-SERVER-KID", "подзадача", { parent_id: "SPR-17-SERVER-ADD_ROLES" });
  task("SPR-17-SERVER-LONE");
  task("SPR-17-SERVER-OLD", "[[Решения]]");
  board.archive(pid, "SPR-17-SERVER-OLD", "дубль", "owner");
  const dec = page("Решения");
  const arch = page("Архитектура", "[[Решения]], [[SPR-17-SERVER-ADD_ROLES]], [[@lead]], [[Решения]] ещё раз, [[Пусто]]");
  const sub = page("Детали", "", arch.id);
  const lonely = page("Одинокая");
  const dead = page("В корзине", "[[Решения]]");
  trashPage(db, pid, dead.id, OWNER);

  const g = projectGraph(db, pid, ALL);
  const edges = g.edges.map((e) => `${e.kind} ${e.from} ${e.to}`).sort();
  const agentId = String(db.prepare("SELECT id FROM agents WHERE name = 'lead'").get()!.id);
  assert.deepEqual(
    edges,
    [
      `link page:${arch.id} agent:${agentId}`,
      `link page:${arch.id} ghost:page:пусто`,
      `link page:${arch.id} page:${dec.id}`,
      `link page:${arch.id} task:SPR-17-SERVER-ADD_ROLES`,
      `parent page:${arch.id} page:${sub.id}`,
      "subtask task:SPR-17-SERVER-ADD_ROLES task:SPR-17-SERVER-KID",
    ].sort(),
  );
  const byKey = new Map(g.nodes.map((n) => [n.key, n]));
  assert.equal(byKey.has(`page:${lonely.id}`), false, "без связей — не показывается");
  assert.equal(byKey.has("task:SPR-17-SERVER-LONE"), false);
  assert.equal(byKey.has("task:SPR-17-SERVER-OLD"), false, "архивные не показываются");
  assert.equal(byKey.has(`page:${dead.id}`), false);
  assert.equal(byKey.get(`page:${arch.id}`)!.degree, 5);
  assert.equal(byKey.get(`page:${arch.id}`)!.page_kind, "free");
  assert.equal(byKey.get(`page:${dec.id}`)!.degree, 1);
  const roles = byKey.get("task:SPR-17-SERVER-ADD_ROLES")!;
  assert.deepEqual([roles.status, roles.with_links, roles.degree], ["new", true, 2]);
  assert.equal(byKey.get("task:SPR-17-SERVER-KID")!.with_links, false);
  const ghost = byKey.get("ghost:page:пусто")!;
  assert.deepEqual([ghost.kind, ghost.label, ghost.link_kind], ["ghost", "Пусто", "page"]);
  assert.deepEqual(byKey.get(`agent:${agentId}`)!.subtitle, "lead · claude");

  const withOrphans = projectGraph(db, pid, { ...ALL, orphans: true });
  const keys = new Set(withOrphans.nodes.map((n) => n.key));
  assert.ok(keys.has(`page:${lonely.id}`) && keys.has("task:SPR-17-SERVER-LONE"));
  assert.equal(keys.has("task:SPR-17-SERVER-OLD"), false);
  assert.equal(keys.has(`page:${dead.id}`), false);

  const pagesOnly = projectGraph(db, pid, { kinds: ["page"], orphans: false });
  assert.deepEqual(
    pagesOnly.edges.map((e) => `${e.kind} ${e.from} ${e.to}`).sort(),
    [`link page:${arch.id} page:${dec.id}`, `parent page:${arch.id} page:${sub.id}`].sort(),
  );
  assert.deepEqual(pagesOnly.nodes.map((n) => n.kind).filter((k) => k !== "page"), []);
  assert.equal(pagesOnly.nodes.find((n) => n.key === `page:${arch.id}`)!.degree, 2);

  const tasks = projectGraph(db, pid, { kinds: ["task"], orphans: false });
  assert.deepEqual(tasks.nodes.map((n) => n.key).sort(), ["task:SPR-17-SERVER-ADD_ROLES", "task:SPR-17-SERVER-KID"]);
});
