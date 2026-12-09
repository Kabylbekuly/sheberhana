import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { CreateProjectSchema } from "@sheberhana/shared";
import { API_DIR, loadApiModules } from "../src/api/app.ts";
import type { ApiContext } from "../src/api/context.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { register } from "../src/api/owner-todos.ts";
import { getAuditMeta } from "../src/core/audit.ts";
import { openDb } from "../src/db/index.ts";
import { addOwnerTodo, doneOwnerTodo, getOwnerTodo } from "../src/db/owner-todos.ts";
import { insertProject } from "../src/db/projects.ts";

async function setup() {
  const db = openDb(":memory:");
  const mk = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/api-owner-todos-${name}`, check: "" }), "2026-12-09 09:00").id;
  const pid = mk("demo");
  const other = mk("other");
  const app = Fastify();
  registerErrorHandler(app);
  const audits: { url: string; meta: unknown }[] = [];
  app.addHook("onResponse", async (req) => {
    const meta = getAuditMeta(req);
    if (meta) audits.push({ url: req.url, meta });
  });
  register(app, { db } as unknown as ApiContext);
  await app.ready();
  return { db, pid, other, app, audits };
}

test("модуль owner-todos подключается автозагрузкой папки api/", () => {
  assert.ok(loadApiModules(API_DIR).some((m) => m.name === "owner-todos"));
});

test("GET /api/owner-todos: список по проекту, open=1 — только незакрытые, без project — все", async (t) => {
  const s = await setup();
  t.after(async () => {
    await s.app.close();
    s.db.close();
  });
  const open = addOwnerTodo(s.db, { project_id: s.pid, task_id: "SPR-72-SHARED-HOLD_EXITS_STORE", text: "Подтвердить доступ", created: "2026-12-09 10:00:00" });
  const closed = addOwnerTodo(s.db, { project_id: s.pid, text: "Закрытое дело", created: "2026-12-09 11:00:00" });
  doneOwnerTodo(s.db, closed.id, "owner", "2026-12-09 12:00:00");
  const foreign = addOwnerTodo(s.db, { project_id: s.other, text: "Чужое дело", created: "2026-12-09 12:30:00" });

  const res = await s.app.inject({ url: `/api/owner-todos?project=${s.pid}` });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().map((x: { id: number }) => x.id), [closed.id, open.id]);
  assert.deepEqual(res.json()[1], open);

  const onlyOpen = await s.app.inject({ url: `/api/owner-todos?project=${s.pid}&open=1` });
  assert.deepEqual(onlyOpen.json(), [open]);
  assert.deepEqual((await s.app.inject({ url: `/api/owner-todos?project=${s.pid}&open=0` })).json().map((x: { id: number }) => x.id), [closed.id, open.id]);
  assert.deepEqual((await s.app.inject({ url: `/api/owner-todos?project=${s.other}` })).json(), [foreign]);
  assert.deepEqual((await s.app.inject({ url: "/api/owner-todos" })).json().map((x: { id: number }) => x.id), [foreign.id, closed.id, open.id]);
  assert.deepEqual((await s.app.inject({ url: "/api/owner-todos?open=1" })).json().map((x: { id: number }) => x.id), [foreign.id, open.id]);

  assert.equal((await s.app.inject({ url: "/api/owner-todos?project=999" })).statusCode, 404);
  assert.equal((await s.app.inject({ url: "/api/owner-todos?project=abc" })).statusCode, 404);
  const badOpen = await s.app.inject({ url: "/api/owner-todos?open=yes" });
  assert.equal(badOpen.statusCode, 400);
  assert.equal(badOpen.json().error, "bad_request");
});

test("POST /api/owner-todos/:id/done: 200 с done_at и done_by, аудит; чужой id — 404; повтор не меняет первую отметку", async (t) => {
  const s = await setup();
  t.after(async () => {
    await s.app.close();
    s.db.close();
  });
  const todo = addOwnerTodo(s.db, { project_id: s.pid, task_id: "SPR-72-SHARED-HOLD_EXITS_STORE", text: "Подтвердить доступ", created: "2026-12-09 10:00:00" });
  const done = (id: number | string) => s.app.inject({ method: "POST", url: `/api/owner-todos/${id}/done` });

  const res = await done(todo.id);
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.id, todo.id);
  assert.equal(body.done_by, "owner");
  assert.match(body.done_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.deepEqual(getOwnerTodo(s.db, todo.id), body);
  assert.deepEqual(s.audits, [
    { url: `/api/owner-todos/${todo.id}/done`, meta: { target: `owner-todo:${todo.id}`, details: { project_id: s.pid, task_id: "SPR-72-SHARED-HOLD_EXITS_STORE" } } },
  ]);

  const again = await done(todo.id);
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.json(), body, "повторная отметка не меняет первую");

  assert.equal((await done(9999)).statusCode, 404);
  assert.equal((await done("abc")).statusCode, 404);
  assert.equal(s.audits.length, 2, "отказы 404 не пишут аудит");
  assert.deepEqual((await s.app.inject({ url: `/api/owner-todos?project=${s.pid}&open=1` })).json(), []);
});
