import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";
import { ApiErrorSchema, CreateProjectSchema, TaskDetailSchema, TaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerTasks } from "../src/api/tasks.ts";

const ID = "SPR-1-SERVER-ONE";
const DONE_BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nGotovo.";

async function setup() {
  const db = openDb(":memory:");
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-return-")));
  execFileSync("git", ["init", "-q", repo]);
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "" }), "2026-11-26 10:00");
  const board = createBoard({ db, bus: new EventBus() });
  const app = Fastify();
  registerErrorHandler(app);
  registerTasks(app, { db, board });
  const base = `/api/projects/${p.id}`;
  const post = (url: string, payload?: unknown) => app.inject({ method: "POST", url: base + url, payload: payload as object });
  const get = (url: string) => app.inject({ method: "GET", url: base + url });
  assert.equal((await post("/tasks", { id: ID, title: "Задача", scope: ["src/a.ts"] })).statusCode, 201);
  return { app, db, board, pid: p.id, base, post, get };
}

type S = Awaited<ReturnType<typeof setup>>;

async function close(s: S) {
  s.board.take(s.pid, ID, "dev-1");
  s.board.update(s.pid, ID, { body: DONE_BODY });
  await s.board.done(s.pid, ID, { force: true, review: false, guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) } });
}

function errorOf(body: string): string {
  return ApiErrorSchema.parse(JSON.parse(body)).error;
}

const PAYLOAD = { text: "поправь", comments: [{ path: "src/a.ts", line: 3, side: "new", text: "нет проверки\nи теста" }] };

test("POST /return: 200, задача в new, файл задачи с разделом и многострочной записью", async () => {
  const s = await setup();
  await close(s);
  const res = await s.post(`/tasks/${ID}/return`, PAYLOAD);
  assert.equal(res.statusCode, 200, res.body);
  const t = TaskSchema.parse(res.json());
  assert.equal(t.status, "new");
  assert.equal(t.returns, 1);
  const d = TaskDetailSchema.parse((await s.get(`/tasks/${ID}`)).json());
  assert.equal(d.events.at(-1)?.kind, "owner_return");
  assert.equal(d.events.at(-1)?.who, "owner");
  const file = (await s.get(`/tasks/${ID}/file`)).body;
  assert.ok(file.includes("## Замечания владельца — возврат 1\n"), file);
  assert.ok(file.includes("· owner · ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: поправь\n  - src/a.ts:3 — нет проверки\n    и теста\n"), file);
});

test("POST /return: 400 на пустое тело, 404 на чужую задачу и проект, 409 на незакрытую", async () => {
  const s = await setup();
  for (const body of [{}, { text: "  " }, { text: "", comments: [] }]) {
    const r = await s.post(`/tasks/${ID}/return`, body);
    assert.equal(r.statusCode, 400, r.body);
    assert.equal(errorOf(r.body), "bad_request");
  }
  const nf = await s.post(`/tasks/SPR-1-SERVER-NONE/return`, PAYLOAD);
  assert.equal(nf.statusCode, 404, nf.body);
  const np = await s.app.inject({ method: "POST", url: `/api/projects/999/tasks/${ID}/return`, payload: PAYLOAD });
  assert.equal(np.statusCode, 404, np.body);
  const c = await s.post(`/tasks/${ID}/return`, PAYLOAD);
  assert.equal(c.statusCode, 409, c.body);
  assert.equal(errorOf(c.body), "conflict");
  const d = TaskDetailSchema.parse((await s.get(`/tasks/${ID}`)).json());
  assert.equal(d.status, "new");
  assert.equal(d.returns, 0);
  assert.ok(!d.events.some((e) => e.kind === "owner_return"));
});

test("POST /return: влитая задача — 409", async () => {
  const s = await setup();
  await close(s);
  s.board.markMerged(s.pid, ID, "abc123", "main");
  const r = await s.post(`/tasks/${ID}/return`, PAYLOAD);
  assert.equal(r.statusCode, 409, r.body);
});
