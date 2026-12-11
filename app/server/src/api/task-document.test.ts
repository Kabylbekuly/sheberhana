import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { CreateProjectSchema, DocResultSchema } from "@sheberhana/shared";
import { openDb } from "../db/index.ts";
import { insertProject } from "../db/projects.ts";
import { EventBus } from "../core/bus.ts";
import { createBoard } from "../core/board.ts";
import { registerErrorHandler } from "./errors.ts";
import { registerTasks } from "./tasks.ts";
import { registerTaskDocument, safeDocPath } from "./task-document.ts";
import { updateTask } from "../db/tasks.ts";
import { gitOk } from "../git/exec.ts";

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-doc-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo }), "2026-12-11 10:00");
  const board = createBoard({ db, bus: new EventBus() });
  const app = Fastify();
  registerErrorHandler(app);
  registerTasks(app, { db, board });
  registerTaskDocument(app, { db });
  t.after(() => void app.close());
  const create = async (id: string, scope: string[]) => {
    const c = await app.inject({ method: "POST", url: `/api/projects/${p.id}/tasks`, payload: { id, title: "Текст", scope } });
    assert.equal(c.statusCode, 201, c.body);
    await gitOk(repo, ["branch", `task/${id}`]);
  };
  const get = (id: string) => app.inject({ method: "GET", url: `/api/projects/${p.id}/tasks/${id}/document` });
  const commitOnBranch = async (id: string, rel: string, text: string) => {
    await gitOk(repo, ["checkout", "-q", `task/${id}`]);
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
    await gitOk(repo, ["add", "."]);
    await gitOk(repo, ["commit", "-q", "-m", "doc"]);
    await gitOk(repo, ["checkout", "-q", "main"]);
  };
  return { app, db, repo, pid: p.id, create, get, commitOnBranch };
}

test("документная задача: текст из ветки, ready по статусу", async (t) => {
  const s = await setup(t);
  await s.create("SPR-1-TEXT-WRITE", ["docs/x.md"]);
  let res = await s.get("SPR-1-TEXT-WRITE");
  assert.equal(res.statusCode, 200, res.body);
  let doc = DocResultSchema.parse(res.json());
  assert.deepEqual([doc.markdown, doc.ready, doc.path], ["", false, "docs/x.md"]);

  await s.commitOnBranch("SPR-1-TEXT-WRITE", "docs/x.md", "# Привет\n");
  updateTask(s.db, s.pid, "SPR-1-TEXT-WRITE", { status: "review" });
  res = await s.get("SPR-1-TEXT-WRITE");
  doc = DocResultSchema.parse(res.json());
  assert.deepEqual([doc.markdown, doc.ready, doc.area], ["# Привет\n", true, "TEXT"]);
});

test("не документная область — 400; неизвестная задача — 404", async (t) => {
  const s = await setup(t);
  await s.create("SPR-1-SERVER-CODE", ["docs/x.md"]);
  assert.equal((await s.get("SPR-1-SERVER-CODE")).statusCode, 400);
  assert.equal((await s.get("SPR-1-TEXT-NONE")).statusCode, 404);
});

test("путь с .. или вне .md не читается", async (t) => {
  const s = await setup(t);
  fs.writeFileSync(path.join(s.repo, "secret.md"), "секрет\n");
  await gitOk(s.repo, ["add", "."]);
  await gitOk(s.repo, ["commit", "-q", "-m", "secret"]);
  await s.create("SPR-1-TEXT-ESC", ["docs/../secret.md", "a.txt"]);
  assert.equal((await s.get("SPR-1-TEXT-ESC")).statusCode, 400);
  assert.equal(safeDocPath("../x.md"), null);
  assert.equal(safeDocPath("/etc/x.md"), null);
  assert.equal(safeDocPath("docs/x.md"), "docs/x.md");
});
