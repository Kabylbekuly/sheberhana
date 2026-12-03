import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";
import { ApiErrorSchema, ArchiveResultSchema, AttentionListSchema, CreateProjectSchema, TaskDetailSchema, TaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerTasks } from "../src/api/tasks.ts";
import { registerDashboard } from "../src/api/dashboard.ts";
import { ensureTaskWorktree, taskWorktree } from "../src/git/worktree.ts";
import type { Pool } from "../src/runner/pool.ts";

function gitIn(dir: string, args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
}

function mkRepo(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-archive-")));
  const dir = path.join(root, "repo");
  fs.mkdirSync(dir);
  gitIn(dir, ["init", "-q", "-b", "main"]);
  gitIn(dir, ["config", "user.email", "t@example.com"]);
  gitIn(dir, ["config", "user.name", "t"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  gitIn(dir, ["add", "."]);
  gitIn(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

function setup() {
  const db = openDb(":memory:");
  const repo = mkRepo();
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "" }), "2026-11-26 10:00");
  const board = createBoard({ db, bus: new EventBus() });
  const app = Fastify();
  registerErrorHandler(app);
  registerTasks(app, { db, board });
  registerDashboard(app, { db, pool: { listAll: () => [] } as unknown as Pool });
  const base = `/api/projects/${p.id}`;
  const post = (url: string, payload?: unknown) => app.inject({ method: "POST", url: base + url, payload: payload as object });
  const create = async (id: string, extra: Record<string, unknown> = {}) => {
    const res = await post("/tasks", { id, title: "Задача", scope: [`src/${id}.ts`], ...extra });
    assert.equal(res.statusCode, 201, res.body);
    return TaskSchema.parse(res.json());
  };
  const archive = (id: string, payload: unknown) => post(`/tasks/${id}/archive`, payload);
  const branches = () => gitIn(repo, ["branch", "--list", "task/*"]).trim();
  return { app, base, repo, post, create, archive, branches };
}

function message(body: string, error: string): string {
  const e = ApiErrorSchema.parse(JSON.parse(body));
  assert.equal(e.error, error);
  return e.message;
}

test("POST archive: hold → old, в журнале archived от owner, задача уходит из «ждёт меня»", async () => {
  const s = setup();
  await s.create("SPR-1-A-DUP");
  assert.equal((await s.post("/tasks/SPR-1-A-DUP/take", { agent: "dev-1" })).statusCode, 200);
  assert.equal((await s.post("/tasks/SPR-1-A-DUP/hold", { reason: "это дубль?" })).statusCode, 200);
  const att = async () =>
    AttentionListSchema.parse((await s.app.inject({ method: "GET", url: "/api/dashboard/attention" })).json()).items.map(
      (i) => i.task_id,
    );
  assert.ok((await att()).includes("SPR-1-A-DUP"));

  const res = await s.archive("SPR-1-A-DUP", { reason: "дубль SPR-1-A-ORIG" });
  assert.equal(res.statusCode, 200, res.body);
  const out = ArchiveResultSchema.parse(res.json());
  assert.equal(out.status, "old");
  assert.equal(out.left_worktree, false);
  assert.equal(out.owner, undefined);
  assert.equal(out.hold_reason, undefined);

  const d = TaskDetailSchema.parse((await s.app.inject({ method: "GET", url: `${s.base}/tasks/SPR-1-A-DUP` })).json());
  const ev = d.events[d.events.length - 1]!;
  assert.equal(ev.kind, "archived");
  assert.equal(ev.who, "owner");
  assert.equal(ev.text, "закрыта без выполнения: дубль SPR-1-A-ORIG");
  assert.ok(!(await att()).includes("SPR-1-A-DUP"));
});

test("POST archive: new и draft тоже уходят в old", async () => {
  const s = setup();
  await s.create("SPR-1-A-N");
  await s.create("SPR-1-A-D", { draft: true });
  for (const id of ["SPR-1-A-N", "SPR-1-A-D"]) {
    const res = await s.archive(id, { reason: "не нужна" });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(ArchiveResultSchema.parse(res.json()).status, "old");
  }
});

test("POST archive: пустая причина — 400; work, review, done, old — 409 по-русски; нет задачи — 404", async () => {
  const s = setup();
  await s.create("SPR-1-A-X");
  for (const payload of [{}, { reason: "" }, { reason: "   " }]) {
    const res = await s.archive("SPR-1-A-X", payload);
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
  }

  await s.post("/tasks/SPR-1-A-X/take", { agent: "dev-1" });
  let res = await s.archive("SPR-1-A-X", { reason: "дубль" });
  assert.equal(res.statusCode, 409);
  assert.match(message(res.body, "conflict"), /в работе.*верни её в new или поставь на паузу/);

  await s.create("SPR-1-A-DN", { body: "## Критерии готовности\n- [x] да\n\n## Итог\nГотово." });
  await s.post("/tasks/SPR-1-A-DN/take", { agent: "dev-2" });
  assert.equal((await s.post("/tasks/SPR-1-A-DN/done", {})).statusCode, 200);
  res = await s.archive("SPR-1-A-DN", { reason: "дубль" });
  assert.equal(res.statusCode, 409);
  assert.match(message(res.body, "conflict"), /уже выполнена/);

  await s.create("SPR-1-A-O");
  assert.equal((await s.archive("SPR-1-A-O", { reason: "дубль" })).statusCode, 200);
  res = await s.archive("SPR-1-A-O", { reason: "дубль" });
  assert.equal(res.statusCode, 409);
  assert.match(message(res.body, "conflict"), /уже в архиве/);

  res = await s.archive("SPR-1-A-NOPE", { reason: "дубль" });
  assert.equal(res.statusCode, 404);
});

test("POST archive: на проверке — 409", async () => {
  // проект с проверкой: done отправляет задачу в review
  const db = openDb(":memory:");
  const repo = mkRepo();
  const p = insertProject(db, CreateProjectSchema.parse({ name: "rv", path: repo, check: "", review: true }), "2026-11-26 10:00");
  const app = Fastify();
  registerErrorHandler(app);
  registerTasks(app, { db, board: createBoard({ db, bus: new EventBus() }) });
  const post = (url: string, payload?: unknown) =>
    app.inject({ method: "POST", url: `/api/projects/${p.id}${url}`, payload: payload as object });
  await post("/tasks", { id: "SPR-1-A-R", title: "t", body: "## Критерии готовности\n- [x] да\n\n## Итог\nГотово." });
  await post("/tasks/SPR-1-A-R/take", { agent: "dev-1" });
  assert.equal(TaskSchema.parse((await post("/tasks/SPR-1-A-R/done", {})).json()).status, "review");
  const res = await post("/tasks/SPR-1-A-R/archive", { reason: "дубль" });
  assert.equal(res.statusCode, 409);
  assert.match(message(res.body, "conflict"), /на проверке/);
});

test("POST archive: чистая рабочая копия и ветка task/<ID> удаляются", async () => {
  const s = setup();
  await s.create("SPR-1-A-WT");
  await ensureTaskWorktree(s.repo, "SPR-1-A-WT");
  const wt = taskWorktree(s.repo, "SPR-1-A-WT");
  fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
  gitIn(wt, ["add", "."]);
  gitIn(wt, ["commit", "-q", "-m", "не влитая работа"]);
  assert.match(s.branches(), /task\/SPR-1-A-WT/);

  const res = await s.archive("SPR-1-A-WT", { reason: "не нужна" });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(ArchiveResultSchema.parse(res.json()).left_worktree, false);
  assert.equal(fs.existsSync(wt), false);
  assert.equal(s.branches(), "");
});

test("POST archive: ветка без рабочей копии тоже удаляется", async () => {
  const s = setup();
  await s.create("SPR-1-A-BR");
  gitIn(s.repo, ["branch", "task/SPR-1-A-BR"]);
  const res = await s.archive("SPR-1-A-BR", { reason: "не нужна" });
  assert.equal(ArchiveResultSchema.parse(res.json()).left_worktree, false);
  assert.equal(s.branches(), "");
});

test("POST archive: рабочая копия с несохранёнными изменениями остаётся, left_worktree: true", async () => {
  const s = setup();
  await s.create("SPR-1-A-DIRTY");
  await ensureTaskWorktree(s.repo, "SPR-1-A-DIRTY");
  const wt = taskWorktree(s.repo, "SPR-1-A-DIRTY");
  fs.writeFileSync(path.join(wt, "draft.txt"), "не закоммичено\n");

  const res = await s.archive("SPR-1-A-DIRTY", { reason: "дубль" });
  assert.equal(res.statusCode, 200, res.body);
  const out = ArchiveResultSchema.parse(res.json());
  assert.equal(out.status, "old");
  assert.equal(out.left_worktree, true);
  assert.equal(fs.existsSync(path.join(wt, "draft.txt")), true);
  assert.match(s.branches(), /task\/SPR-1-A-DIRTY/);
});
