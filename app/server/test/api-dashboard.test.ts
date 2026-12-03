import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ApiErrorSchema,
  AttentionListSchema,
  CreateProjectSchema,
  CreateTaskSchema,
  DashboardSchema,
  FeedPageSchema,
  HomeSchema,
  ProjectOverviewSchema,
  RunnerSchema,
} from "@sheberhana/shared";
import { z } from "zod";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { runningRuns } from "../src/db/runs.ts";
import { insertOrchestra, insertOrchestraMessage, updateOrchestra } from "../src/db/orchestra.ts";
import { WAIT_OWNER_TEXT } from "../src/orchestra/rounds.ts";

test("/api/dashboard: ideas_waiting — число идей всех проектов, ждущих владельца; архивные не считаются", async () => {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", afterClose: () => db.close() });
  const get = async () => DashboardSchema.parse((await app.inject({ method: "GET", url: "/api/dashboard", headers: { authorization: `Bearer ${TOKEN}` } })).json());
  assert.equal((await get()).ideas_waiting, 0);
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "q", path: "/tmp/q", check: "true" }), "2026-11-25 10:00").id;
  const c = insertOrchestra(db, { project_id: pid, goal: "Чат", kind: "idea", created: "2026-11-28 10:00:00" });
  insertOrchestraMessage(db, { build_id: c.build.id, author: "orchestrator", kind: "system", text: WAIT_OWNER_TEXT, created: "2026-11-28 10:00:00" });
  updateOrchestra(db, c.orchestra.id, { status: "paused", updated: "2026-11-28 10:00:00" });
  const before = await get();
  assert.equal(before.ideas_waiting, 1);
  assert.equal(before.projects[0]!.waiting, 1);

  // Архивация обнуляет и ideas_waiting, и waiting проекта
  const archRes = await app.inject({ method: "POST", url: `/api/ideas/orchestra:${c.orchestra.id}/archive`, headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(archRes.statusCode, 200);
  const archivedDash = await get();
  assert.equal(archivedDash.ideas_waiting, 0);
  assert.equal(archivedDash.projects[0]!.waiting, 0);

  // Возврат из архива снова учитывает идею
  const unarchRes = await app.inject({ method: "POST", url: `/api/ideas/orchestra:${c.orchestra.id}/unarchive`, headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(unarchRes.statusCode, 200);
  const restoredDash = await get();
  assert.equal(restoredDash.ideas_waiting, 1);
  assert.equal(restoredDash.projects[0]!.waiting, 1);

  updateOrchestra(db, c.orchestra.id, { status: "stopped", updated: "2026-11-28 10:01:00" });
  insertOrchestraMessage(db, { build_id: c.build.id, author: "orchestrator", kind: "system", text: "Остановлено", created: "2026-11-28 10:01:00" });
  assert.equal((await get()).ideas_waiting, 0);
  await app.close();
});
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { buildApp } from "../src/api/app.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { gitOk } from "../src/git/exec.ts";
import { PhonePairSchema } from "@sheberhana/shared";
import { SESSION_COOKIE, readCookie } from "../src/token.ts";
import { createMcpKey, createMcpRequest } from "../src/db/mcp-keys.ts";
import { setAuditMeta } from "../src/core/audit.ts";

const TOKEN = "t".repeat(32);
const auth = { authorization: `Bearer ${TOKEN}` };

async function mkRepo(root: string, name: string): Promise<string> {
  const repo = path.join(root, name);
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

async function until(cond: () => boolean, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-dashboard-")));
  const db = openDb(":memory:");
  const mk = async (name: string) =>
    insertProject(
      db,
      CreateProjectSchema.parse({ name, path: await mkRepo(root, name), check: "true", review: false }),
      "2026-11-25 10:00",
    ).id;
  const a = await mk("alpha");
  const b = await mk("beta");
  const fake = createFakeAdapter({ delayMs: 10 });
  const app = buildApp({ db, token: TOKEN, version: "1.0.0", engines: { fake, claude: fake }, pollMs: 20 });
  // тот же db: задачи и паузы пишем напрямую в доску
  const board = createBoard({ db, bus: new EventBus() });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const get = (url: string, headers: Record<string, string> = auth) => app.inject({ method: "GET", url, headers });
  return { db, app, board, a, b, get };
}

test("три маршрута панели: 401 без токена", async (t) => {
  const s = await setup(t);
  for (const url of ["/api/dashboard", "/api/dashboard/feed", "/api/dashboard/attention", "/api/dashboard/home"]) {
    const res = await s.get(url, {});
    assert.equal(res.statusCode, 401, url);
  }
});

test("панель: состояния проектов, итоги, живой исполнитель и «ждёт меня»", async (t) => {
  const s = await setup(t);
  // beta: агент поставил задачу на паузу — вопрос владельцу
  s.board.create(s.b, CreateTaskSchema.parse({ id: "SPR-1-B-ASK", title: "Спросить", scope: ["src/ask/"] }));
  s.board.take(s.b, "SPR-1-B-ASK", "dev-9");
  s.board.hold(s.b, "SPR-1-B-ASK", "какой формат даты?");
  // alpha: исполнитель поддельного движка
  s.board.create(s.a, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "Первая", scope: ["src/one/"] }));
  const started = await s.app.inject({ method: "POST", url: `/api/projects/${s.a}/runners`, headers: auth, payload: { count: 1 } });
  assert.equal(started.statusCode, 201, started.body);
  await until(() => runningRuns(s.db, s.a).length === 1);
  const runners = z.array(RunnerSchema).parse((await s.get("/api/runners")).json());
  assert.equal(runners.length, 1);

  const dash = DashboardSchema.parse((await s.get("/api/dashboard")).json());
  assert.equal(dash.projects.length, 2);
  const byId = new Map(dash.projects.map((p) => [p.id, p]));
  assert.equal(byId.get(s.b)?.state, "waiting");
  assert.equal(dash.totals.projects, 2);
  assert.equal(dash.totals.waiting, 1);
  assert.equal(dash.totals.agents, 1);
  assert.equal(dash.totals.working + dash.totals.waiting + dash.totals.idle + dash.totals.error, 2);

  const att = AttentionListSchema.parse((await s.get("/api/dashboard/attention")).json());
  assert.equal(att.items.length, 1);
  assert.equal(att.items[0]!.kind, "question");
  assert.equal(att.items[0]!.project_id, s.b);
  assert.equal(att.items[0]!.task_id, "SPR-1-B-ASK");
  assert.equal(att.items[0]!.text, "какой формат даты?");

  const onlyA = AttentionListSchema.parse((await s.get(`/api/dashboard/attention?project=${s.a}`)).json());
  assert.deepEqual(onlyA.items, []);
  const onlyB = AttentionListSchema.parse((await s.get(`/api/dashboard/attention?project=${s.b}`)).json());
  assert.equal(onlyB.items.length, 1);

  for (const bad of ["999", "abc"]) {
    const res = await s.get(`/api/dashboard/attention?project=${bad}`);
    assert.equal(res.statusCode, 404, bad);
    assert.equal(ApiErrorSchema.parse(res.json()).error, "not_found");
  }
});

test("«ждёт меня» по API: вопрос с вариантами и blocks, сбой исполнителя — stalled после вопроса", async (t) => {
  const s = await setup(t);
  const mk = (id: string, depends_on: string[] = []) =>
    s.board.create(s.b, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`], depends_on }));
  mk("SPR-1-B-ASK");
  s.board.take(s.b, "SPR-1-B-ASK", "dev-9");
  mk("SPR-1-B-NEXT", ["SPR-1-B-ASK"]);
  s.board.ask(s.b, "SPR-1-B-ASK", { question: "Расширить scope?", options: ["да", "нет"] });
  mk("SPR-1-B-ST");
  s.board.take(s.b, "SPR-1-B-ST", "dev-8");
  s.board.hold(s.b, "SPR-1-B-ST", "dev-8 завершился, не закрыв задачу", "auto");

  const att = AttentionListSchema.parse((await s.get(`/api/dashboard/attention?project=${s.b}`)).json());
  assert.deepEqual(att.items.map((i) => `${i.kind}:${i.task_id}`), ["question:SPR-1-B-ASK", "stalled:SPR-1-B-ST"]);
  const q = att.items[0]!;
  assert.equal(q.question, "Расширить scope?");
  assert.deepEqual(q.options, ["да", "нет"]);
  assert.equal(q.details, "");
  assert.equal(q.blocks, 1);
  assert.equal(att.items[1]!.changed_files, null); // рабочей копии нет
});

test("лента: фильтры, курсор, ошибки запроса", async (t) => {
  const s = await setup(t);
  s.board.create(s.a, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "Первая", scope: ["src/one/"] }));
  s.board.take(s.a, "SPR-1-A-ONE", "dev-1");
  s.board.note(s.a, "SPR-1-A-ONE", "dev-1", "сделал половину");
  s.board.hold(s.a, "SPR-1-A-ONE", "нужен ответ");
  s.board.create(s.b, CreateTaskSchema.parse({ id: "SPR-1-B-TWO", title: "Вторая", scope: ["src/two/"] }));

  const all = FeedPageSchema.parse((await s.get("/api/dashboard/feed")).json());
  assert.ok(all.items.length >= 5);
  assert.equal(all.next_before, null);

  // курсор: по две записи, страницы не пересекаются и вместе дают всю ленту
  const seen: string[] = [];
  let before: string | null = null;
  for (let i = 0; i < 20; i++) {
    const url: string = `/api/dashboard/feed?limit=2${before ? `&before=${encodeURIComponent(before)}` : ""}`;
    const res = await s.get(url);
    assert.equal(res.statusCode, 200, res.body);
    const page = FeedPageSchema.parse(res.json());
    assert.ok(page.items.length <= 2);
    seen.push(...page.items.map((x) => JSON.stringify(x)));
    before = page.next_before;
    if (!before) break;
  }
  assert.equal(before, null);
  assert.deepEqual(seen, all.items.map((x) => JSON.stringify(x)));
  assert.equal(new Set(seen).size, seen.length);

  const onlyB = FeedPageSchema.parse((await s.get(`/api/dashboard/feed?project=${s.b}`)).json());
  assert.ok(onlyB.items.length >= 1 && onlyB.items.length < all.items.length);
  assert.ok(onlyB.items.every((x) => x.project_id === s.b));

  const agent = FeedPageSchema.parse((await s.get("/api/dashboard/feed?agent=dev-1")).json());
  assert.ok(agent.items.length >= 1 && agent.items.every((x) => x.who === "dev-1"));

  const kinds = FeedPageSchema.parse((await s.get("/api/dashboard/feed?kind=hold,note")).json());
  assert.ok(kinds.items.length >= 1 && kinds.items.every((x) => x.kind === "hold" || x.kind === "note"));

  for (const q of ["kind=nope", "limit=0", "limit=201", "limit=abc", "project=abc"]) {
    const res = await s.get(`/api/dashboard/feed?${q}`);
    assert.equal(res.statusCode, 400, q);
    const err = ApiErrorSchema.parse(res.json());
    assert.equal(err.error, "bad_request");
    assert.ok(err.message.length > 0);
  }
  assert.equal((await s.get("/api/dashboard/feed?project=999")).statusCode, 404);
});

test("GET /api/dashboard/home: 14 дней, фильтр по проекту, 404 и 400", async (t) => {
  const s = await setup(t);
  s.board.create(s.a, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "Первая", scope: ["src/one/"] }));
  const all = HomeSchema.parse((await s.get("/api/dashboard/home")).json());
  assert.equal(all.project_id, null);
  assert.equal(all.days.length, 14);
  assert.equal(all.days[13]!.date, all.date);
  assert.equal(all.today.created, 1);
  const one = HomeSchema.parse((await s.get(`/api/dashboard/home?project=${s.b}`)).json());
  assert.equal(one.project_id, s.b);
  assert.equal(one.today.created, 0);
  assert.equal((await s.get("/api/dashboard/home?project=999")).statusCode, 404);
  assert.equal((await s.get("/api/dashboard/home?project=abc")).statusCode, 404);
  // старые маршруты на месте
  assert.equal((await s.get("/api/dashboard")).statusCode, 200);
  assert.equal((await s.get("/api/dashboard/attention")).statusCode, 200);
});

test("GET /api/dashboard/feed?important=1: без note, resume, run_finished; неверное значение — 400", async (t) => {
  const s = await setup(t);
  s.board.create(s.a, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "Первая" }));
  s.board.take(s.a, "SPR-1-A-ONE", "dev-1");
  s.board.note(s.a, "SPR-1-A-ONE", "dev-1", "сделал половину");
  s.board.hold(s.a, "SPR-1-A-ONE", "нужен ответ");
  s.board.resume(s.a, "SPR-1-A-ONE");
  const all = FeedPageSchema.parse((await s.get("/api/dashboard/feed")).json());
  assert.ok(all.items.some((i) => i.kind === "note") && all.items.some((i) => i.kind === "resume"));
  const res = await s.get("/api/dashboard/feed?important=1");
  assert.equal(res.statusCode, 200);
  const kinds = FeedPageSchema.parse(res.json()).items.map((i) => i.kind);
  assert.ok(kinds.includes("hold") && kinds.includes("take"));
  assert.ok(kinds.every((k) => !["note", "resume", "run_finished"].includes(k)));
  assert.equal((await s.get("/api/dashboard/feed?important=yes")).statusCode, 400);
});

test("GET /api/projects/overview: прежние counts", async (t) => {
  const s = await setup(t);
  s.board.create(s.a, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "Первая", scope: ["src/one/"] }));
  s.board.create(s.a, CreateTaskSchema.parse({ id: "SPR-1-A-TWO", title: "Вторая", scope: ["src/two/"] }));
  s.board.take(s.a, "SPR-1-A-TWO", "dev-1");
  const res = await s.get("/api/projects/overview");
  assert.equal(res.statusCode, 200);
  const list = z.array(ProjectOverviewSchema).parse(res.json());
  const byId = new Map(list.map((p) => [p.id, p]));
  assert.deepEqual(byId.get(s.a)!.counts, { draft: 0, new: 1, work: 1, review: 0, hold: 0, done: 0, old: 0 });
  assert.deepEqual(byId.get(s.b)!.counts, { draft: 0, new: 0, work: 0, review: 0, hold: 0, done: 0, old: 0 });
});

// SPR-59-SERVER-CHAT_SECURITY_FOLLOWUP: аргументы запросов MCP (check — команда оболочки) в «Ждёт меня» — только
// владельцу по токену; кука пары телефона и человек получают «просит: <tool>» без аргументов.
test("/api/dashboard/attention: аргументы запроса MCP — владельцу, телефону и человеку — без них", async (t) => {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", afterClose: () => db.close() });
  app.addHook("onRequest", async (req) => {
    const a = req.headers["x-test-actor"];
    if (typeof a === "string" && a.startsWith("user:")) setAuditMeta(req, { actor: a as `user:${number}` });
  });
  t.after(() => app.close());
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "q", path: "/tmp/q", check: "true" }), "2026-11-25 10:00").id;
  const { key: _secret, ...key } = createMcpKey(db, { name: "внешний", level: "manage", mode: "ask" });
  createMcpRequest(db, { key, tool: "update_task", args: { project_id: pid, task_id: "SPR-1-SERVER-A", check: "rm -rf ~/секрет", body: "подмена" } });
  const mcpItem = (body: string) => AttentionListSchema.parse(JSON.parse(body)).items.find((i) => i.kind === "mcp_request");

  for (const url of ["/api/dashboard/attention", `/api/dashboard/attention?project=${pid}`]) {
    const own = await app.inject({ url, headers: auth });
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(mcpItem(own.body)?.text, "внешний ИИ «внешний» просит: update_task (task_id SPR-1-SERVER-A, check rm -rf ~/секрет, body подмена)");
  }

  const pair = PhonePairSchema.parse((await app.inject({ method: "POST", url: "/api/pair", headers: auth })).json());
  const host = "mac.tail1234.ts.net";
  const opened = await app.inject({ url: `/pair/${pair.code}`, headers: { host, "user-agent": "iPhone Safari" } });
  const raw = opened.headers["set-cookie"];
  const session = readCookie((Array.isArray(raw) ? raw[0] : raw)?.split(";")[0], SESSION_COOKIE);
  assert.ok(session, "нет куки сессии");
  for (const url of ["/api/dashboard/attention", `/api/dashboard/attention?project=${pid}`]) {
    const phone: { statusCode: number; body: string } = await app.inject({ url, headers: { host, origin: `https://${host}`, cookie: `${SESSION_COOKIE}=${session}` } });
    assert.equal(phone.statusCode, 200, phone.body);
    assert.equal(mcpItem(phone.body)?.text, "внешний ИИ «внешний» просит: update_task");
    assert.equal(mcpItem(phone.body)?.mcp_tool, "update_task");
    assert.ok(!phone.body.includes("секрет") && !phone.body.includes("подмена"), phone.body);
  }

  // любой не владелец — тоже без аргументов: явное разрешение владельцу, а не маска телефона
  const user = await app.inject({ url: "/api/dashboard/attention", headers: { ...auth, "x-test-actor": "user:7" } });
  assert.equal(user.statusCode, 200, user.body);
  assert.equal(mcpItem(user.body)?.text, "внешний ИИ «внешний» просит: update_task");
  assert.ok(!user.body.includes("секрет"));
});
