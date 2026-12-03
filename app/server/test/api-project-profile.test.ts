import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";
import { ApiErrorSchema, KB_OWNER, ProjectOverviewSchema, ProjectSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import { insertPage } from "../src/db/kb.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerProjects } from "../src/api/projects.ts";

function mkRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-profile-")));
  execFileSync("git", ["init", "-q", dir]);
  return dir;
}

async function setup() {
  const db = openDb(":memory:");
  const app = Fastify();
  registerErrorHandler(app);
  registerProjects(app, { db });
  const res = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "demo", path: mkRepo() } });
  assert.equal(res.statusCode, 201);
  const id = ProjectSchema.parse(res.json()).id;
  const patch = (payload: unknown) => app.inject({ method: "PATCH", url: `/api/projects/${id}`, payload: payload as object });
  const overview = async () => {
    const r = await app.inject({ method: "GET", url: "/api/projects/overview" });
    assert.equal(r.statusCode, 200);
    return ProjectOverviewSchema.array().parse(r.json())[0]!;
  };
  return { db, app, id, patch, overview };
}

function assertBadRequest(res: { statusCode: number; body: string }): void {
  assert.equal(res.statusCode, 400, res.body);
  assert.equal(ApiErrorSchema.parse(JSON.parse(res.body)).error, "bad_request");
}

test("POST принимает поля паспорта, GET отдаёт их", async () => {
  const db = openDb(":memory:");
  const app = Fastify();
  registerErrorHandler(app);
  registerProjects(app, { db });
  const res = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: {
      name: "p",
      path: mkRepo(),
      description: "Доска задач",
      stack: ["TypeScript"],
      goal: "Паспорт",
      rules: "Без новых пакетов",
      links: [{ label: "сайт", url: "https://example.com" }],
      max_runners: 3,
      default_budget_usd: 2,
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  const p = ProjectSchema.parse(res.json());
  const got = ProjectSchema.parse((await app.inject({ method: "GET", url: `/api/projects/${p.id}` })).json());
  assert.equal(got.description, "Доска задач");
  assert.deepEqual(got.stack, ["TypeScript"]);
  assert.equal(got.goal, "Паспорт");
  assert.equal(got.rules, "Без новых пакетов");
  assert.deepEqual(got.links, [{ label: "сайт", url: "https://example.com" }]);
  assert.equal(got.max_runners, 3);
  assert.equal(got.default_budget_usd, 2);
});

test("PATCH: описание сохраняется; новый проект — значения по умолчанию", async () => {
  const s = await setup();
  const before = await s.overview();
  assert.equal(before.description, "");
  assert.deepEqual(before.stack, []);
  assert.deepEqual(before.links, []);
  assert.equal(before.max_runners, 5);
  const res = await s.patch({ description: "Что это и для кого", links: [{ label: "доки", url: "http://docs.local/x" }] });
  assert.equal(res.statusCode, 200, res.body);
  const p = ProjectSchema.parse(res.json());
  assert.equal(p.description, "Что это и для кого");
  assert.deepEqual(p.links, [{ label: "доки", url: "http://docs.local/x" }]);
  assert.equal((await s.overview()).description, "Что это и для кого");
});

test("PATCH: ссылка javascript: отклоняется ошибкой проверки", async () => {
  const s = await setup();
  assertBadRequest(await s.patch({ links: [{ label: "x", url: "javascript:alert(1)" }] }));
  assertBadRequest(await s.patch({ links: [{ label: "x", url: "ftp://example.com" }] }));
  assertBadRequest(await s.patch({ links: [{ label: "", url: "https://example.com" }] }));
  assert.deepEqual((await s.overview()).links, []);
});

test("PATCH: max_runners 0 и 11 отклоняются, 1 и 10 принимаются", async () => {
  const s = await setup();
  assertBadRequest(await s.patch({ max_runners: 0 }));
  assertBadRequest(await s.patch({ max_runners: 11 }));
  assertBadRequest(await s.patch({ max_runners: 2.5 }));
  assert.equal((await s.patch({ max_runners: 1 })).statusCode, 200);
  assert.equal((await s.patch({ max_runners: 10 })).statusCode, 200);
  assert.equal((await s.overview()).max_runners, 10);
});

test("PATCH: длины и число элементов, потолок расхода", async () => {
  const s = await setup();
  assertBadRequest(await s.patch({ description: "x".repeat(2001) }));
  assertBadRequest(await s.patch({ goal: "x".repeat(1001) }));
  assertBadRequest(await s.patch({ rules: "x".repeat(4001) }));
  assertBadRequest(await s.patch({ stack: Array.from({ length: 21 }, (_, i) => `s${i}`) }));
  assertBadRequest(await s.patch({ links: Array.from({ length: 11 }, () => ({ label: "a", url: "https://a.b" })) }));
  assertBadRequest(await s.patch({ default_budget_usd: 0 }));
  assertBadRequest(await s.patch({ default_budget_usd: -1 }));
  assert.equal(ProjectSchema.parse((await s.patch({ default_budget_usd: 5 })).json()).default_budget_usd, 5);
  assert.equal(ProjectSchema.parse((await s.patch({ default_budget_usd: null })).json()).default_budget_usd, undefined);
});

test("обзор: readiness без описания и без агентов — эти пункты не выполнены", async () => {
  const s = await setup();
  const r = (await s.overview()).readiness!;
  const done = Object.fromEntries(r.items.map((i) => [i.key, i.done]));
  assert.equal(done.description, false);
  assert.equal(done.agents, false);
  assert.equal(done.goal, false);
  assert.equal(done.rules, false);
  assert.equal(done.check, false);
  // стартовые страницы без текста не считаются
  assert.equal(done.kb, false);
  assert.equal(r.total, 6);
  assert.equal(r.done, 0);
});

test("обзор: readiness — все пункты выполнены", async () => {
  const s = await setup();
  assert.equal((await s.patch({ description: "d", goal: "g", rules: "r", check: "npm test" })).statusCode, 200);
  insertAgent(s.db, { name: "dev-1", role: "worker", engine: "claude", allowed_commands: [] });
  insertPage(s.db, {
    project_id: s.id,
    parent_id: null,
    kind: "free",
    title: "Заметка",
    body: "Текст",
    position: 9,
    author: KB_OWNER,
    author_kind: "owner",
    created: "2026-11-26 10:00:00",
  });
  const r = (await s.overview()).readiness!;
  assert.ok(r.items.every((i) => i.done), JSON.stringify(r.items));
  assert.equal(r.done, 6);
});

test("выбор агента: по умолчанию off и таблица областей; PATCH режима и таблицы, null — по умолчанию", async () => {
  const s = await setup();
  const before = await s.overview();
  assert.equal(before.agent_pick, "off");
  assert.deepEqual(before.area_roles, {
    WEB: "frontend",
    SERVER: "backend",
    CORE: "backend",
    BOARD: "backend",
    SHARED: "backend",
    ENGINES: "backend",
    DOCS: "writer",
  });
  const res = await s.patch({ agent_pick: "rotate", area_roles: { WEB: "frontend", API: "backend", DOCS: "writer" } });
  assert.equal(res.statusCode, 200, res.body);
  const p = ProjectSchema.parse(res.json());
  assert.equal(p.agent_pick, "rotate");
  assert.deepEqual(p.area_roles, { WEB: "frontend", API: "backend", DOCS: "writer" });
  assert.equal((await s.overview()).agent_pick, "rotate");
  const back = ProjectSchema.parse((await s.patch({ area_roles: null })).json());
  assert.equal(back.area_roles?.WEB, "frontend");
  assert.equal(back.area_roles?.SERVER, "backend");
  assert.equal(back.agent_pick, "rotate");
});

test("выбор агента: неверный режим, область, ключ роли и неизвестная роль отклоняются", async () => {
  const s = await setup();
  assertBadRequest(await s.patch({ agent_pick: "auto" }));
  assertBadRequest(await s.patch({ area_roles: { web: "frontend" } }));
  assertBadRequest(await s.patch({ area_roles: { WEB: "Frontend" } }));
  assertBadRequest(await s.patch({ area_roles: ["WEB"] }));
  const unknown = await s.patch({ area_roles: { WEB: "frontend", OPS: "wizard" } });
  assertBadRequest(unknown);
  assert.match(unknown.body, /Нет ролей: wizard/);
  const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`A${i}`, "backend"]));
  assertBadRequest(await s.patch({ area_roles: many }));
  const after = await s.overview();
  assert.equal(after.agent_pick, "off");
  assert.equal(after.area_roles?.WEB, "frontend");
});
