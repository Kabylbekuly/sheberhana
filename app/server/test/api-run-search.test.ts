import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { CreateProjectSchema, RunSearchResultSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { upsertRunDoc } from "../src/db/run-search.ts";
import type { RunDoc } from "../src/db/run-search.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerRunSearch } from "../src/api/run-search.ts";

function setup() {
  const db = openDb(":memory:");
  const mk = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "true", review: false }), "2026-11-25 10:00");
  const p = mk("demo");
  const other = mk("other");
  const app = Fastify();
  registerErrorHandler(app);
  registerRunSearch(app, { db });
  const doc = (projectId: number, ref: string, over: Partial<RunDoc> = {}): RunDoc => ({
    projectId,
    kind: "run",
    ref,
    taskId: "T-1",
    title: `Запуск ${ref}`,
    status: "done",
    files: ["app/a.ts"],
    body: "обычный текст",
    outcome: "итог",
    at: "2026-12-01 10:00:00",
    sourceMtime: 1,
    ...over,
  });
  const addRun = (projectId: number) =>
    Number(
      db
        .prepare("INSERT INTO runs (project_id, task_id, agent, role, engine, started) VALUES (?, 'T-1', 'a', 'dev', 'fake', '2026-12-01 10:00:00')")
        .run(projectId).lastInsertRowid,
    );
  const get = (url: string) => app.inject({ method: "GET", url });
  return { db, p, other, app, doc, addRun, get, base: `/api/projects/${p.id}/search/runs` };
}

test("поиск: попадание, фильтр по виду, indexed и pending", async (t) => {
  const s = setup();
  t.after(() => s.app.close());
  upsertRunDoc(s.db, s.doc(s.p.id, "101", { body: "починили: миграция базы" }));
  upsertRunDoc(s.db, s.doc(s.p.id, "T-2", { kind: "task", taskId: "T-2", body: "миграция в задаче" }));
  upsertRunDoc(s.db, s.doc(s.p.id, "103", { body: "ничего общего" }));
  const r1 = s.addRun(s.p.id);
  s.addRun(s.p.id); // запуск без документа
  upsertRunDoc(s.db, s.doc(s.p.id, String(r1)));

  const res = await s.get(`${s.base}?q=миграция`);
  assert.equal(res.statusCode, 200);
  const body = RunSearchResultSchema.parse(res.json());
  assert.equal(body.total, 2);
  assert.equal(body.hits.length, 2);
  assert.equal(body.indexed, 4);
  assert.equal(body.pending, 1);
  assert.deepEqual(body.hits.map((h) => h.kind).sort(), ["run", "task"]);

  const onlyTask = RunSearchResultSchema.parse((await s.get(`${s.base}?q=миграция&kind=task`)).json());
  assert.deepEqual(onlyTask.hits.map((h) => h.taskId), ["T-2"]);
  assert.equal(onlyTask.total, 1);
});

test("пустой результат — 200 и нули в hits, счётчики на месте", async (t) => {
  const s = setup();
  t.after(() => s.app.close());
  upsertRunDoc(s.db, s.doc(s.p.id, "1"));
  const res = await s.get(`${s.base}?q=${encodeURIComponent("несуществующее")}`);
  assert.equal(res.statusCode, 200);
  const body = RunSearchResultSchema.parse(res.json());
  assert.deepEqual(body.hits, []);
  assert.equal(body.total, 0);
  assert.equal(body.indexed, 1);
  assert.equal(body.pending, 0);
  // запрос из одних знаков препинания — тоже пусто, не ошибка
  const punct = await s.get(`${s.base}?q=${encodeURIComponent("!!! ***")}`);
  assert.equal(punct.statusCode, 200);
  assert.equal(RunSearchResultSchema.parse(punct.json()).total, 0);
});

test("limit ограничивает hits, total остаётся полным; по умолчанию 10", async (t) => {
  const s = setup();
  t.after(() => s.app.close());
  for (let i = 1; i <= 12; i++) upsertRunDoc(s.db, s.doc(s.p.id, String(i), { body: "общее слово" }));
  const lim = RunSearchResultSchema.parse((await s.get(`${s.base}?q=общее&limit=3`)).json());
  assert.equal(lim.hits.length, 3);
  assert.equal(lim.total, 12);
  const def = RunSearchResultSchema.parse((await s.get(`${s.base}?q=общее`)).json());
  assert.equal(def.hits.length, 10);
  assert.equal(def.total, 12);
});

test("плохой запрос — 400 с понятным текстом", async (t) => {
  const s = setup();
  t.after(() => s.app.close());
  for (const qs of ["", "?q=", "?limit=5", `?q=${"а".repeat(201)}`, "?q=x&limit=0", "?q=x&limit=51", "?q=x&limit=abc", "?q=x&kind=other", "?q=a&q=b"]) {
    const res = await s.get(`${s.base}${qs}`);
    assert.equal(res.statusCode, 400, qs);
    assert.equal(res.json().error, "bad_request", qs);
    assert.match(res.json().message, /Неверные параметры поиска/, qs);
  }
});

test("чужой и неизвестный проект — 404, документы другого проекта не видны", async (t) => {
  const s = setup();
  t.after(() => s.app.close());
  upsertRunDoc(s.db, s.doc(s.other.id, "1", { body: "секрет другого" }));
  s.addRun(s.other.id);
  const mine = RunSearchResultSchema.parse((await s.get(`${s.base}?q=секрет`)).json());
  assert.equal(mine.total, 0);
  assert.equal(mine.indexed, 0);
  assert.equal(mine.pending, 0);
  for (const pid of ["9999", "abc", "-1"]) {
    const res = await s.get(`/api/projects/${pid}/search/runs?q=x`);
    assert.equal(res.statusCode, 404, pid);
    assert.equal(res.json().error, "not_found");
  }
});
