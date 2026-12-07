import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { ApiErrorSchema, HealthSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import { start } from "../src/main.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { runningRuns } from "../src/db/runs.ts";
import { insertExam } from "../src/db/exams.ts";

const TOKEN = "t".repeat(64);

function make() {
  return buildApp({ db: openDb(":memory:"), token: TOKEN, version: "1.2.3" });
}

test("без заголовка — 401 в формате ApiError", async () => {
  const res = await make().inject({ url: "/api/health" });
  assert.equal(res.statusCode, 401);
  const body = ApiErrorSchema.parse(res.json());
  assert.equal(body.error, "unauthorized");
});

test("неверный токен — 401", async () => {
  const res = await make().inject({ url: "/api/health", headers: { authorization: "Bearer wrong" } });
  assert.equal(res.statusCode, 401);
});

test("верный токен — 200 и HealthSchema", async () => {
  const res = await make().inject({ url: "/api/health", headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.statusCode, 200);
  const body = HealthSchema.parse(res.json());
  assert.ok(body.db.schemaVersion >= 1);
  assert.equal(body.version, "1.2.3");
});

test("неизвестный путь с токеном — 404 в формате ApiError", async () => {
  const res = await make().inject({ url: "/api/nope", headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.statusCode, 404);
  ApiErrorSchema.parse(res.json());
});

test("start слушает 127.0.0.1 и создаёт токен 0600", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-api-"));
  const { app } = await start({ port: 0, home });
  try {
    assert.equal((app.server.address() as AddressInfo).address, "127.0.0.1");
    assert.equal(fs.statSync(path.join(home, "token")).mode & 0o777, 0o600);
    // вход с телефона и web push не открывают сервис наружу: по-прежнему только 127.0.0.1; ключи VAPID — 0600
    assert.equal(fs.statSync(path.join(home, "vapid.json")).mode & 0o777, 0o600);
  } finally {
    await app.close();
  }
});

test("маршруты этапа закрыты токеном", async () => {
  const app = make();
  const no = await app.inject({ url: "/api/projects" });
  assert.equal(no.statusCode, 401);
  const ok = await app.inject({ url: "/api/projects", headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(ok.statusCode, 200);
});

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 15000): Promise<void> {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function tmpRepo(): Promise<string> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-wire-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

const headers = { authorization: `Bearer ${TOKEN}` };

test("сквозной путь: проект → задача → исполнитель → done и merged", async (t) => {
  const repo = await tmpRepo();
  t.after(() => fs.rmSync(path.dirname(repo), { recursive: true, force: true }));
  const app = buildApp({
    db: openDb(":memory:"),
    token: TOKEN,
    version: "1",
    engines: { fake: createFakeAdapter({ delayMs: 10 }) },
    pollMs: 20,
  });
  const call = (method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({ method, url, headers, payload });
  try {
    const pr = await call("POST", "/api/projects", { name: "demo", path: repo, check: "true", review: false });
    assert.equal(pr.statusCode, 201, pr.body);
    const base = `/api/projects/${pr.json().id}`;
    const tk = await call("POST", base + "/tasks", { id: "SPR-1-A-ONE", title: "one", scope: ["src/one/"] });
    assert.equal(tk.statusCode, 201, tk.body);
    const st = await call("POST", base + "/runners", { count: 1, engine: "fake", auto_merge: true });
    assert.equal(st.statusCode, 201, st.body);
    await waitFor(async () => {
      const list = (await call("GET", base + "/runners")).json() as { alive: boolean }[];
      return list.length > 0 && list.every((r) => !r.alive);
    });
    const task = (await call("GET", base + "/tasks/SPR-1-A-ONE")).json();
    assert.equal(task.status, "done");
    assert.ok(task.merged, JSON.stringify(task));
    const runs = (await call("GET", base + "/runs?task=SPR-1-A-ONE")).json();
    assert.equal(runs.length, 1);
    const audit = (await call("GET", `/api/audit?project=${pr.json().id}`)).json() as {
      items: { actor: string; action: string; target: string }[];
    };
    const actions = audit.items.map((x) => x.action);
    assert.ok(actions.includes("project.create"));
    assert.ok(actions.includes("task.create"));
    assert.ok(actions.includes("runners.start"));
    assert.ok(actions.includes("task.take"));
    assert.ok(actions.includes("task.done"));
    assert.ok(actions.includes("task.merge"));
    const verify = (await call("GET", "/api/audit/verify")).json() as { ok: boolean; checked: number };
    assert.equal(verify.ok, true);
    assert.ok(verify.checked >= 6);
  } finally {
    await app.close();
  }
});

test("append_only проекта: задачи с общим index.ts обе берутся, общий другой путь — 409 как раньше", async (t) => {
  const repo = await tmpRepo();
  t.after(() => fs.rmSync(path.dirname(repo), { recursive: true, force: true }));
  const app = make();
  const call = (method: "POST" | "PATCH", url: string, payload?: object) => app.inject({ method, url, headers, payload });
  try {
    const pr = await call("POST", "/api/projects", { name: "ao", path: repo });
    assert.equal(pr.statusCode, 201, pr.body);
    const base = `/api/projects/${pr.json().id}`;
    const tasks: [string, string[]][] = [
      ["SPR-1-A-ONE", ["src/one/", "app/shared/src/index.ts"]],
      ["SPR-1-A-TWO", ["src/two/", "app/shared/src/index.ts"]],
      ["SPR-1-A-THREE", ["src/one/x.ts", "app/shared/src/index.ts"]],
    ];
    for (const [id, scope] of tasks) {
      assert.equal((await call("POST", base + "/tasks", { id, title: id, scope })).statusCode, 201);
    }
    // без настройки вторая задача ждёт первую
    assert.equal((await call("POST", base + "/tasks/SPR-1-A-ONE/take", { agent: "a1" })).statusCode, 200);
    assert.equal((await call("POST", base + "/tasks/SPR-1-A-TWO/take", { agent: "a2" })).statusCode, 409);
    const patched = await call("PATCH", base, { append_only: ["app/shared/src/index.ts"] });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.deepEqual(patched.json().append_only, ["app/shared/src/index.ts"]);
    const two = await call("POST", base + "/tasks/SPR-1-A-TWO/take", { agent: "a2" });
    assert.equal(two.statusCode, 200, two.body);
    const three = await call("POST", base + "/tasks/SPR-1-A-THREE/take", { agent: "a3" });
    assert.equal(three.statusCode, 409, three.body);
    assert.match(three.body, /SPR-1-A-ONE/);
  } finally {
    await app.close();
  }
});

test("app.close() останавливает живых исполнителей", async (t) => {
  const repo = await tmpRepo();
  t.after(() => fs.rmSync(path.dirname(repo), { recursive: true, force: true }));
  const db = openDb(":memory:");
  const app = buildApp({
    db,
    token: TOKEN,
    version: "1",
    engines: { fake: createFakeAdapter({ delayMs: 3000 }) },
    pollMs: 20,
  });
  const pr = await app.inject({
    method: "POST", url: "/api/projects", headers,
    payload: { name: "demo", path: repo, check: "true", review: false },
  });
  const base = `/api/projects/${pr.json().id}`;
  await app.inject({
    method: "POST", url: base + "/tasks", headers,
    payload: { id: "SPR-1-A-ONE", title: "one", scope: ["src/one/"] },
  });
  const st = await app.inject({ method: "POST", url: base + "/runners", headers, payload: { count: 1, engine: "fake" } });
  assert.equal(st.statusCode, 201, st.body);
  await waitFor(() => runningRuns(db).length > 0);
  await app.close();
  assert.equal(runningRuns(db).length, 0);
});

test("экзамены моделей: POST /api/projects/:pid/exams, GET /api/exams/:id, список, остановка, отчёт, ошибки", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-api-mx-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  const g = (...args: string[]) => gitOk(repo, args);
  await g("init", "-q", "-b", "main");
  await g("config", "user.email", "t@t");
  await g("config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await g("add", "-A");
  await g("commit", "-qm", "init");
  await g("checkout", "-q", "-b", "task/SPR-1-SERVER-X");
  fs.writeFileSync(path.join(repo, "shared.txt"), "x\n");
  await g("commit", "-qam", "x");
  await g("checkout", "-q", "main");
  await g("merge", "-q", "--no-ff", "-m", "Merge x", "task/SPR-1-SERVER-X");
  const sha = (await g("rev-parse", "HEAD")).stdout.trim();

  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "1", engines: { fake: createFakeAdapter({ delayMs: 0 }) }, pollMs: 20 });
  t.after(async () => {
    await app.close();
    fs.rmSync(`${repo}-wt`, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const call = async (method: "GET" | "POST", url: string, payload?: object) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}` }, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.json() };
  };
  const p = await call("POST", "/api/projects", { name: "p", path: repo, check: "true" });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const pid = p.body.id as number;
  const exams = `/api/projects/${pid}/exams`;

  // нет влитых задач — 400; размер вне 5..30 — 400; нет проекта или экзамена — 404
  assert.equal((await call("POST", exams, { engine: "fake", model: "m", size: 5 })).status, 400);
  assert.equal((await call("POST", exams, { engine: "fake", model: "m", size: 4 })).status, 400);
  assert.equal((await call("POST", exams, { engine: "fake", model: "m", size: 31 })).status, 400);
  assert.equal((await call("POST", "/api/projects/999/exams", { engine: "fake", model: "m", size: 5 })).status, 404);
  assert.equal((await call("GET", "/api/exams/999")).status, 404);
  assert.deepEqual((await call("GET", "/api/usage/complexity")).body.exams, undefined, "экзаменов не было — поля нет");

  const c = await call("POST", `/api/projects/${pid}/tasks`, { id: "SPR-1-SERVER-X", title: "x", scope: ["shared.txt"] });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  db.prepare("UPDATE tasks SET status = 'done', merged = ? WHERE project_id = ? AND id = ?").run(sha, pid, "SPR-1-SERVER-X");

  const started = await call("POST", exams, { engine: "fake", model: "m", size: 5, budget_usd: 2 });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.equal(started.body.budget_usd, 2);
  assert.equal(started.body.items.length, 1);
  const id = started.body.id as number;

  let exam = (await call("GET", `/api/exams/${id}`)).body;
  for (let i = 0; i < 500 && exam.status === "running"; i++) {
    await new Promise((r) => setTimeout(r, 20));
    exam = (await call("GET", `/api/exams/${id}`)).body;
  }
  assert.equal(exam.status, "finished");
  assert.equal(exam.items[0].status, "done");
  assert.equal(exam.summary[0].total, 1);
  assert.deepEqual((await call("GET", exams)).body.map((e: { id: number }) => e.id), [id]);
  assert.equal((await call("POST", `/api/exams/${id}/stop`)).status, 409);
  const report = await call("GET", `/api/usage/complexity?project=${pid}`);
  assert.equal(report.status, 200);
  assert.deepEqual(report.body.exams, exam.summary);

  // идущий экзамен (в базе running) — второй POST 409 без зависимости от таймингов; его можно остановить
  const busy = insertExam(db, {
    project_id: pid, engine: "fake", model: "m", size: 5, complexity: null, budget_usd: 10, started: "2026-11-30 10:00:00", items: [],
  });
  assert.equal((await call("POST", exams, { engine: "fake", model: "m", size: 5 })).status, 409);
  const stopped = await call("POST", `/api/exams/${busy.id}/stop`);
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.status, "stopped");
});
