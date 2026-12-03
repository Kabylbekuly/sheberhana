import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApiErrorSchema, CreateKbPageSchema, CreateProjectSchema, DocSuggestResultSchema, KB_OWNER, WorkDocSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { USER_COOKIE } from "../src/auth/guard.ts";
import { issueLoginCode } from "../src/auth/sessions.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getRun } from "../src/db/runs.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { createPage } from "../src/kb/pages.ts";
import { activeSuggests } from "../src/workdoc/suggest.ts";

// POST /api/projects/:pid/docs/:id/suggest (SPR-54-SERVER-WORK_DOC_SUGGEST).

type T = { after: (fn: () => void | Promise<void>) => void };

const TOKEN = "t".repeat(64);
const HOST = "mac.tail1234.ts.net";
const T0 = "2026-12-02 10:00:00";
const VARIANT = { kind: "task", title: "Экспорт CSV", summary: "Кнопка и маршрут", area: "SERVER", priority: "P2" };

function fakeClaude(seen: EngineJob[], gate: { wait: Promise<void> | null }): EngineAdapter {
  const usage: EngineEvent = { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.001, model: "haiku" };
  return {
    name: "claude",
    async *run(job) {
      seen.push(job);
      if (gate.wait) await gate.wait;
      yield { type: "text", text: JSON.stringify({ variants: [VARIANT] }) };
      yield usage;
      yield { type: "end", exit_code: 0 };
    },
  };
}

function setup(t: T, opts: { plans?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-api-doc-suggest-")));
  const db = openDb(":memory:");
  const seen: EngineJob[] = [];
  const gate: { wait: Promise<void> | null } = { wait: null };
  const app = buildApp({
    db,
    token: TOKEN,
    version: "test",
    engines: { claude: fakeClaude(seen, gate) },
    ...(opts.plans === false ? {} : { plansDir: path.join(root, "plans") }),
    afterClose: () => db.close(),
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "alpha", path: root, check: "true", review: false }), "2026-12-02 10:00").id;
  const anya = createUser(db, { name: "Аня", time: T0 });
  const borya = createUser(db, { name: "Боря", time: T0 });
  ensureProjectMember(db, { project_id: pid, user_id: anya.id, role: "member", time: T0, added_by: 1 });
  ensureProjectMember(db, { project_id: pid, user_id: borya.id, role: "viewer", time: T0, added_by: 1 });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const owner = async (method: "GET" | "POST", url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as unknown) : undefined };
  };
  const loginUser = async (userId: number) => {
    const { code } = issueLoginCode(db, userId, Date.now());
    const res = await app.inject({ url: `/login/${code}`, headers: { host: HOST, "user-agent": "Test" } });
    assert.equal(res.statusCode, 302, res.body);
    const m = new RegExp(`${USER_COOKIE}=([^;]+)`).exec(String(res.headers["set-cookie"]));
    assert.ok(m);
    return async (url: string, payload: unknown) => {
      const r = await app.inject({ method: "POST", url, headers: { host: HOST, origin: `https://${HOST}`, cookie: `${USER_COOKIE}=${m[1]!}` }, payload: payload as object });
      return { status: r.statusCode, body: r.body ? (JSON.parse(r.body) as unknown) : undefined };
    };
  };
  return { db, app, pid, seen, gate, owner, loginUser, anya: anya.id, borya: borya.id };
}

test("200 у владельца: варианты и run_id запуска лёгкой модели", async (t) => {
  const s = setup(t);
  const doc = WorkDocSchema.parse((await s.owner("POST", `/api/projects/${s.pid}/docs`, { title: "Рабочий" })).body);
  const res = await s.owner("POST", `/api/projects/${s.pid}/docs/${doc.id}/suggest`, { text: "Нужен экспорт", before: "Раздел" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const out = DocSuggestResultSchema.parse(res.body);
  assert.deepEqual(out.variants, [VARIANT]);
  assert.ok(out.run_id !== null);
  const run = getRun(s.db, out.run_id);
  assert.equal(run?.engine, "claude");
  assert.equal(run?.model, "claude-haiku-5-5");
  assert.equal(s.seen.length, 1);
  assert.match(s.seen[0]!.prompt, /Нужен экспорт/);
});

test("400 на пустой text и лишнее поле, 404 на обычную страницу базы и чужой :pid", async (t) => {
  const s = setup(t);
  const doc = WorkDocSchema.parse((await s.owner("POST", `/api/projects/${s.pid}/docs`, { title: "Рабочий" })).body);
  const url = `/api/projects/${s.pid}/docs/${doc.id}/suggest`;
  for (const body of [{ text: "" }, { text: "   " }, {}, { text: "a", extra: 1 }]) {
    const res = await s.owner("POST", url, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(ApiErrorSchema.parse(res.body).error, "bad_request");
  }
  const page = createPage(s.db, s.pid, CreateKbPageSchema.parse({ title: "Обычная", body: "x" }), { name: KB_OWNER, kind: "owner" });
  for (const u of [`/api/projects/${s.pid}/docs/${page.id}/suggest`, `/api/projects/${s.pid}/docs/abc/suggest`, `/api/projects/9999/docs/${doc.id}/suggest`, `/api/projects/x/docs/${doc.id}/suggest`]) {
    const res = await s.owner("POST", u, { text: "абзац" });
    assert.equal(res.status, 404, u);
    assert.equal(ApiErrorSchema.parse(res.body).error, "not_found");
  }
  assert.equal(s.seen.length, 0);
});

test("409 без папки планов", async (t) => {
  const s = setup(t, { plans: false });
  const doc = WorkDocSchema.parse((await s.owner("POST", `/api/projects/${s.pid}/docs`, { title: "Рабочий" })).body);
  const res = await s.owner("POST", `/api/projects/${s.pid}/docs/${doc.id}/suggest`, { text: "абзац" });
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { error: "conflict", message: "планирование не настроено" });
  assert.equal(s.seen.length, 0);
});

test("участник — 200, наблюдатель — 403", async (t) => {
  const s = setup(t);
  const doc = WorkDocSchema.parse((await s.owner("POST", `/api/projects/${s.pid}/docs`, { title: "Рабочий" })).body);
  const url = `/api/projects/${s.pid}/docs/${doc.id}/suggest`;
  const member = await s.loginUser(s.anya);
  assert.equal((await member(url, { text: "абзац" })).status, 200);
  const viewer = await s.loginUser(s.borya);
  assert.equal((await viewer(url, { text: "абзац" })).status, 403);
  assert.equal(s.seen.length, 1);
});

test("лимит на человека — по сессии: третий одновременный запрос участника → 409, владелец в это время проходит", async (t) => {
  const s = setup(t);
  const doc = WorkDocSchema.parse((await s.owner("POST", `/api/projects/${s.pid}/docs`, { title: "Рабочий" })).body);
  const url = `/api/projects/${s.pid}/docs/${doc.id}/suggest`;
  const member = await s.loginUser(s.anya);
  let open!: () => void;
  s.gate.wait = new Promise<void>((resolve) => (open = resolve));
  const held = [member(url, { text: "абзац" }), member(url, { text: "абзац" })];
  while (activeSuggests(`user:${s.anya}`) < 2) await new Promise((r) => setImmediate(r));
  const third = await member(url, { text: "абзац" });
  assert.equal(third.status, 409);
  assert.match(ApiErrorSchema.parse(third.body).message, /^у вас уже идут 2 запроса вариантов/);
  const mine = s.owner("POST", url, { text: "абзац" });
  while (activeSuggests("owner") < 1) await new Promise((r) => setImmediate(r));
  open();
  assert.equal((await mine).status, 200);
  for (const r of await Promise.all(held)) assert.equal(r.status, 200);
  assert.equal(activeSuggests(), 0);
});
