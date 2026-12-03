import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";
import { ApiErrorSchema, ProjectSchema, ProjectSummarySchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { listPages } from "../src/db/kb.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerProjects } from "../src/api/projects.ts";
import { createGithub } from "../src/git/github.ts";

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-prj-")));
}

function mkRepo(): string {
  const dir = tmp();
  execFileSync("git", ["init", "-q", dir]);
  return dir;
}

function mkApp() {
  const app = Fastify();
  registerErrorHandler(app);
  registerProjects(app, { db: openDb(":memory:") });
  return app;
}

function assertApiError(body: string, error: string): void {
  const e = ApiErrorSchema.parse(JSON.parse(body));
  assert.equal(e.error, error);
}

test("merge_mode: local по умолчанию; POST/PATCH pr требуют доступного авторизованного gh", async (t) => {
  const app = Fastify();
  const db = openDb(":memory:");
  const repo = mkRepo();
  t.after(async () => { await app.close(); db.close(); fs.rmSync(repo, { recursive: true, force: true }); });
  let failure = "missing";
  const calls: string[][] = [];
  const github = createGithub(async (_repo, args) => {
    calls.push(args);
    const bad = failure === "missing" || (failure === "auth" && args[0] === "auth");
    return { code: bad ? 1 : 0, stdout: "", stderr: bad ? "gh unavailable" : "" };
  });
  registerErrorHandler(app);
  registerProjects(app, { db, github });
  const created = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "demo", path: repo } });
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().merge_mode, "local");
  assert.deepEqual(calls, []);
  const url = `/api/projects/${created.json().id}`;
  for (failure of ["missing", "auth"]) {
    const res = await app.inject({ method: "PATCH", url, payload: { merge_mode: "pr" } });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(res.body, /gh auth login/);
    assert.equal((await app.inject({ method: "GET", url })).json().merge_mode, "local");
  }
  failure = "";
  const res = await app.inject({ method: "PATCH", url, payload: { merge_mode: "pr" } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().merge_mode, "pr");
  assert.equal((await app.inject({ method: "GET", url })).json().merge_mode, "pr");
  assert.equal((await app.inject({ method: "PATCH", url, payload: { merge_mode: "wrong" } })).statusCode, 400);
  failure = "missing";
  assert.equal((await app.inject({ method: "PATCH", url, payload: { merge_mode: "local" } })).statusCode, 200);
  const other = mkRepo();
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  const rejected = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "pr", path: other, merge_mode: "pr" } });
  assert.equal(rejected.statusCode, 400);
  failure = "";
  const accepted = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "pr", path: other, merge_mode: "pr" } });
  assert.equal(accepted.statusCode, 201);
  assert.equal(accepted.json().merge_mode, "pr");
});

test("merge_mode pr: смена пути проверяет gh в новой папке; у local-проекта смена пути gh не трогает", async (t) => {
  const app = Fastify();
  const db = openDb(":memory:");
  const repos = [mkRepo(), mkRepo(), mkRepo()];
  t.after(async () => { await app.close(); db.close(); for (const r of repos) fs.rmSync(r, { recursive: true, force: true }); });
  let ok = true;
  const cwds: string[] = [];
  const github = createGithub(async (cwd) => {
    cwds.push(cwd);
    return { code: ok ? 0 : 1, stdout: "", stderr: ok ? "" : "not logged in" };
  });
  registerErrorHandler(app);
  registerProjects(app, { db, github });
  const local = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "local", path: repos[0] } });
  ok = false;
  const moved = await app.inject({ method: "PATCH", url: `/api/projects/${local.json().id}`, payload: { path: repos[1] } });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.deepEqual(cwds, []);
  ok = true;
  const pr = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "pr", path: repos[0], merge_mode: "pr" } });
  assert.equal(pr.statusCode, 201, pr.body);
  const url = `/api/projects/${pr.json().id}`;
  cwds.length = 0;
  ok = false;
  const rejected = await app.inject({ method: "PATCH", url, payload: { path: repos[2] } });
  assert.equal(rejected.statusCode, 400);
  assert.match(rejected.body, /gh auth login/);
  assert.equal(cwds[0], repos[2], "gh проверяется в новой папке");
  assert.equal((await app.inject({ method: "GET", url })).json().path, repos[0]);
  ok = true;
  const accepted = await app.inject({ method: "PATCH", url, payload: { path: repos[2] } });
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(accepted.json().path, repos[2]);
});

test("append_only: по умолчанию пусто, POST, PATCH, GET и проверка путей", async () => {
  const app = mkApp();
  const plain = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "a", path: mkRepo() } });
  assert.deepEqual(plain.json().append_only, []);
  const created = await app.inject({ method: "POST", url: "/api/projects", payload: {
    name: "b", path: mkRepo(), append_only: ["app/shared/src/index.ts"],
  } });
  assert.equal(created.statusCode, 201, created.body);
  assert.deepEqual(ProjectSchema.parse(created.json()).append_only, ["app/shared/src/index.ts"]);
  const url = `/api/projects/${created.json().id}`;
  for (const append_only of [["a/index.ts", "b/index.ts"], []]) {
    const patched = await app.inject({ method: "PATCH", url, payload: { append_only } });
    assert.equal(patched.statusCode, 200);
    assert.deepEqual((await app.inject({ method: "GET", url })).json().append_only, append_only);
  }
  for (const p of ["", "/tmp/x", "../x", "a//b"]) {
    assert.equal((await app.inject({ method: "PATCH", url, payload: { append_only: [p] } })).statusCode, 400);
  }
  await app.close();
});

test("preview: по умолчанию null, POST, PATCH, null убирает, проверка полей", async () => {
  const app = mkApp();
  const plain = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "a", path: mkRepo() } });
  assert.equal(plain.json().preview, null);
  const preview = { command: "npm run dev -w @sheberhana/web -- --port {port} --strictPort", url_path: "/projects" };
  const created = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "b", path: mkRepo(), preview } });
  assert.equal(created.statusCode, 201, created.body);
  assert.deepEqual(ProjectSchema.parse(created.json()).preview, preview);
  const url = `/api/projects/${created.json().id}`;
  const patched = await app.inject({ method: "PATCH", url, payload: { preview: { command: "make dev PORT={port}" } } });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.deepEqual((await app.inject({ method: "GET", url })).json().preview, { command: "make dev PORT={port}" });
  // PATCH без поля не трогает
  await app.inject({ method: "PATCH", url, payload: { goal: "x" } });
  assert.deepEqual((await app.inject({ method: "GET", url })).json().preview, { command: "make dev PORT={port}" });
  for (const bad of [{ command: "" }, { command: "x", url_path: "projects" }, { url_path: "/" }]) {
    assert.equal((await app.inject({ method: "PATCH", url, payload: { preview: bad } })).statusCode, 400);
  }
  assert.equal((await app.inject({ method: "PATCH", url, payload: { preview: null } })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url })).json().preview, null);
  await app.close();
});

test("clone_paths: default, POST, PATCH, GET и проверка путей", async () => {
  const app = mkApp();
  const plain = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "a", path: mkRepo() } });
  assert.deepEqual(plain.json().clone_paths, []);
  const created = await app.inject({ method: "POST", url: "/api/projects", payload: {
    name: "b", path: mkRepo(), clone_paths: ["app/node_modules"],
  } });
  assert.equal(created.statusCode, 201);
  assert.deepEqual(created.json().clone_paths, ["app/node_modules"]);
  const url = `/api/projects/${created.json().id}`;
  for (const clone_paths of [["node_modules", ".venv"], []]) {
    const patched = await app.inject({ method: "PATCH", url, payload: { clone_paths } });
    assert.equal(patched.statusCode, 200);
    assert.deepEqual((await app.inject({ method: "GET", url })).json().clone_paths, clone_paths);
  }
  for (const p of ["", "/tmp/x", "../x", "a/../b", ".git", "a//b"]) {
    assert.equal((await app.inject({ method: "PATCH", url, payload: { clone_paths: [p] } })).statusCode, 400);
  }
  await app.close();
});

test("создание проекта на репозитории и чтение", async () => {
  const app = mkApp();
  const repo = mkRepo();
  const res = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "demo", path: repo } });
  assert.equal(res.statusCode, 201);
  const p = ProjectSchema.parse(res.json());
  assert.equal(p.path, repo);
  assert.equal(p.main_branch, "main");
  const got = await app.inject({ method: "GET", url: "/api/projects/" + p.id });
  assert.equal(got.statusCode, 200);
  assert.deepEqual(got.json(), p);
});

test("GET /api/projects/:id/summary: пустой проект — нули и null; 404 на неизвестный", async () => {
  const app = mkApp();
  const created = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "demo", path: mkRepo() } });
  const p = ProjectSchema.parse(created.json());
  const res = await app.inject({ method: "GET", url: `/api/projects/${p.id}/summary` });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(ProjectSummarySchema.parse(res.json()), {
    waiting: { count: 0, top3: [] },
    live: [],
    stuck: { count: 0, top3: [] },
    plan: null,
    merged_7d: 0,
    cost_today: 0,
    cost_7d: 0,
    estimates_alert: null,
  });
  for (const id of ["999", "abc"]) {
    const bad = await app.inject({ method: "GET", url: `/api/projects/${id}/summary` });
    assert.equal(bad.statusCode, 404, id);
  }
});

test("новый проект сразу получает четыре стартовые страницы", async () => {
  const db = openDb(":memory:");
  const app = Fastify();
  registerErrorHandler(app);
  registerProjects(app, { db });
  const res = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "kb", path: mkRepo() } });
  assert.equal(res.statusCode, 201);
  const p = ProjectSchema.parse(res.json());
  const pages = listPages(db, p.id, { deleted: false });
  assert.equal(pages.length, 4);
  assert.deepEqual(pages.map((x) => x.kind).sort(), ["decisions", "overview", "questions", "requirements"]);
});

test("путь через симлинк сохраняется после realpath", async () => {
  const app = mkApp();
  const repo = mkRepo();
  const link = path.join(tmp(), "link");
  fs.symlinkSync(repo, link);
  const res = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "l", path: link } });
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().path, repo);
});

test("список проектов", async () => {
  const app = mkApp();
  for (const name of ["a", "b"]) {
    const r = await app.inject({ method: "POST", url: "/api/projects", payload: { name, path: mkRepo() } });
    assert.equal(r.statusCode, 201);
  }
  const res = await app.inject({ method: "GET", url: "/api/projects" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().map((p: { name: string }) => p.name), ["a", "b"]);
});

test("PATCH меняет check и setup", async () => {
  const app = mkApp();
  const c = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "demo", path: mkRepo() } });
  const id = c.json().id;
  const res = await app.inject({
    method: "PATCH",
    url: "/api/projects/" + id,
    payload: { check: "npm test", setup: "npm ci" },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().check, "npm test");
  assert.equal(res.json().setup, "npm ci");
  assert.equal(res.json().name, "demo");
});

test("check_fast: по умолчанию пусто, меняется PATCH, пустая строка убирает", async () => {
  const app = mkApp();
  const c = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "demo", path: mkRepo() } });
  assert.equal(c.json().check_fast, "");
  const id = c.json().id;
  const cmd = "test ! -f app/package.json || (cd app && node scripts/check-fast.ts {main})";
  const res = await app.inject({ method: "PATCH", url: "/api/projects/" + id, payload: { check_fast: cmd } });
  assert.equal(res.statusCode, 200);
  assert.equal(ProjectSchema.parse(res.json()).check_fast, cmd);
  assert.equal(res.json().check, "");
  const got = await app.inject({ method: "GET", url: "/api/projects/" + id });
  assert.equal(got.json().check_fast, cmd);
  const off = await app.inject({ method: "PATCH", url: "/api/projects/" + id, payload: { check_fast: "" } });
  assert.equal(off.json().check_fast, "");
  const bad = await app.inject({ method: "PATCH", url: "/api/projects/" + id, payload: { check_fast: 5 } });
  assert.equal(bad.statusCode, 400);
});

test("merge_check: по умолчанию пусто, задаётся при создании, меняется PATCH, пустая строка убирает", async () => {
  const app = mkApp();
  const c = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "demo", path: mkRepo() } });
  assert.equal(c.json().merge_check, "");
  const id = c.json().id;
  const cmd = "test ! -f app/package.json || (cd app && npm test)";
  const res = await app.inject({ method: "PATCH", url: "/api/projects/" + id, payload: { merge_check: cmd } });
  assert.equal(res.statusCode, 200);
  assert.equal(ProjectSchema.parse(res.json()).merge_check, cmd);
  assert.equal(res.json().check, "");
  assert.equal(res.json().check_fast, "");
  const got = await app.inject({ method: "GET", url: "/api/projects/" + id });
  assert.equal(got.json().merge_check, cmd);
  const off = await app.inject({ method: "PATCH", url: "/api/projects/" + id, payload: { merge_check: "" } });
  assert.equal(off.json().merge_check, "");
  const bad = await app.inject({ method: "PATCH", url: "/api/projects/" + id, payload: { merge_check: 5 } });
  assert.equal(bad.statusCode, 400);
  const made = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "b", path: mkRepo(), merge_check: "npm test" } });
  assert.equal(made.statusCode, 201);
  assert.equal(made.json().merge_check, "npm test");
});

test("commands: по умолчанию пусто, задаются при создании и меняются PATCH", async () => {
  const app = mkApp();
  const plain = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "a", path: mkRepo() } });
  assert.deepEqual(plain.json().commands, []);
  const c = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { name: "b", path: mkRepo(), commands: ["sh", "flutter gen-l10n"] },
  });
  assert.equal(c.statusCode, 201);
  assert.deepEqual(ProjectSchema.parse(c.json()).commands, ["sh", "flutter gen-l10n"]);
  const id = c.json().id;
  const res = await app.inject({ method: "PATCH", url: "/api/projects/" + id, payload: { commands: ["npm run gen"] } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().commands, ["npm run gen"]);
  const got = await app.inject({ method: "GET", url: "/api/projects/" + id });
  assert.deepEqual(got.json().commands, ["npm run gen"]);
  const bad = await app.inject({ method: "PATCH", url: "/api/projects/" + id, payload: { commands: [" "] } });
  assert.equal(bad.statusCode, 400);
});

test("PATCH path проверяет репозиторий", async () => {
  const app = mkApp();
  const c = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "demo", path: mkRepo() } });
  const id = c.json().id;
  const bad = await app.inject({ method: "PATCH", url: "/api/projects/" + id, payload: { path: tmp() } });
  assert.equal(bad.statusCode, 400);
  const other = mkRepo();
  const ok = await app.inject({ method: "PATCH", url: "/api/projects/" + id, payload: { path: other } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().path, other);
});

test("400 на неверное тело", async () => {
  const app = mkApp();
  const res = await app.inject({ method: "POST", url: "/api/projects", payload: { path: "относительный" } });
  assert.equal(res.statusCode, 400);
  assertApiError(res.body, "bad_request");
  assert.match(res.json().message, /name/);
});

test("400 на папку без git, подпапку репозитория и несуществующий путь", async () => {
  const app = mkApp();
  const dir = tmp();
  const res = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "x", path: dir } });
  assert.equal(res.statusCode, 400);
  assertApiError(res.body, "bad_request");
  assert.equal(res.json().message, dir + " — не git-репозиторий (нет .git)");

  const repo = mkRepo();
  fs.mkdirSync(path.join(repo, "sub"));
  const sub = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "x", path: path.join(repo, "sub") } });
  assert.equal(sub.statusCode, 400);
  assert.equal(sub.json().message, `${path.join(repo, "sub")} — подпапка репозитория, подключите корень: ${repo}`);

  const missing = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "x", path: path.join(dir, "нет") } });
  assert.equal(missing.statusCode, 400);
  assert.equal(missing.json().message, `Папки ${path.join(dir, "нет")} нет`);
});

test("404 на неизвестный и нечисловой id", async () => {
  const app = mkApp();
  for (const [method, id] of [["GET", "99"], ["PATCH", "99"], ["GET", "abc"]] as const) {
    const res = await app.inject({ method, url: "/api/projects/" + id, payload: method === "PATCH" ? {} : undefined });
    assert.equal(res.statusCode, 404, method + " " + id);
    assertApiError(res.body, "not_found");
  }
});

test("409 на тот же путь", async () => {
  const app = mkApp();
  const repo = mkRepo();
  const a = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "a", path: repo } });
  assert.equal(a.statusCode, 201);
  const b = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "b", path: repo } });
  assert.equal(b.statusCode, 409);
  assertApiError(b.body, "conflict");

  const c = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "c", path: mkRepo() } });
  const p = await app.inject({ method: "PATCH", url: "/api/projects/" + c.json().id, payload: { path: repo } });
  assert.equal(p.statusCode, 409);
});
