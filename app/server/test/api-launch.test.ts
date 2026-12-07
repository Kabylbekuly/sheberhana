import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema, LaunchSchema, LaunchSettingsSchema, LaunchStateSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask } from "../src/db/tasks.ts";
import { buildApp } from "../src/api/app.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { gitOk } from "../src/git/exec.ts";

const TOKEN = "t".repeat(32);
const auth = { authorization: `Bearer ${TOKEN}` };

type App = ReturnType<typeof buildApp>;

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

async function until(cond: () => boolean | Promise<boolean>, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-launch-api-")));
  const db = openDb(":memory:");
  const pid = insertProject(
    db,
    CreateProjectSchema.parse({ name: "demo", path: await mkRepo(root, "demo"), check: "true", review: false }),
    "2026-11-25 10:00",
  ).id;
  const fake = createFakeAdapter({ delayMs: 10 });
  const apps: App[] = [];
  // afterClose пуст: база общая для «перезапусков» в одном тесте
  const make = (): App => {
    const a = buildApp({ db, token: TOKEN, version: "1.0.0", engines: { fake, claude: fake }, pollMs: 20, afterClose: () => {} });
    apps.push(a);
    return a;
  };
  t.after(async () => {
    for (const a of apps) await a.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const mkTask = async (app: App, id: string) => {
    const c = await app.inject({
      method: "POST",
      url: `/api/projects/${pid}/tasks`,
      headers: auth,
      payload: CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }),
    });
    assert.equal(c.statusCode, 201, c.body);
  };
  const startDay = (app: App, ids: string[]) =>
    app.inject({
      method: "POST",
      url: "/api/launch",
      headers: auth,
      payload: { tasks: ids.map((task_id) => ({ project_id: pid, task_id })) },
    });
  return { db, pid, make, mkTask, startDay };
}

test("пустое состояние, токен и настройки", async (t) => {
  const { make } = await setup(t);
  const app = make();
  assert.equal((await app.inject({ method: "GET", url: "/api/launch" })).statusCode, 401);
  const got = await app.inject({ method: "GET", url: "/api/launch", headers: auth });
  assert.equal(got.statusCode, 200);
  assert.deepEqual(LaunchStateSchema.parse(got.json()), { launch: null });

  assert.equal((await app.inject({ method: "POST", url: "/api/launch/stop", headers: auth })).statusCode, 409);

  const conc = async () =>
    LaunchSettingsSchema.parse((await app.inject({ method: "GET", url: "/api/launch/settings", headers: auth })).json()).concurrency;
  assert.equal(await conc(), 2);
  const put = await app.inject({ method: "PUT", url: "/api/launch/settings", headers: auth, payload: { concurrency: 3 } });
  assert.equal(put.statusCode, 200, put.body);
  assert.equal(LaunchSettingsSchema.parse(put.json()).concurrency, 3);
  assert.equal(await conc(), 3);
  const bad = await app.inject({ method: "PUT", url: "/api/launch/settings", headers: auth, payload: { concurrency: 0 } });
  assert.equal(bad.statusCode, 400, bad.body);
  assert.equal(await conc(), 3);
});

test("запуск дня: 201, задачи сделаны, повторный запуск 409, не-new 400", async (t) => {
  const { pid, db, make, mkTask, startDay } = await setup(t);
  const app = make();
  await mkTask(app, "SPR-1-A-ONE");
  await mkTask(app, "SPR-1-A-TWO");

  const missing = await startDay(app, ["SPR-1-A-NOPE"]);
  assert.equal(missing.statusCode, 400, missing.body);

  const start = await startDay(app, ["SPR-1-A-ONE", "SPR-1-A-TWO"]);
  assert.equal(start.statusCode, 201, start.body);
  const launch = LaunchSchema.parse(start.json());
  assert.equal(launch.status, "running");
  assert.equal(launch.progress.picked, 2);

  assert.equal((await startDay(app, ["SPR-1-A-ONE"])).statusCode, 409);

  await until(() => ["SPR-1-A-ONE", "SPR-1-A-TWO"].every((id) => getTask(db, pid, id)?.status === "done"));
  const state = LaunchStateSchema.parse((await app.inject({ method: "GET", url: "/api/launch", headers: auth })).json());
  assert.equal(state.launch?.id, launch.id);

  await until(async () => {
    const s = LaunchStateSchema.parse((await app.inject({ method: "GET", url: "/api/launch", headers: auth })).json());
    return s.launch?.status === "finished";
  });

  const notNew = await startDay(app, ["SPR-1-A-ONE"]);
  assert.equal(notNew.statusCode, 400, notNew.body);
  assert.match(notNew.body, /SPR-1-A-ONE/);
});

test("остановка дня", async (t) => {
  const { make, mkTask, startDay } = await setup(t);
  const app = make();
  await mkTask(app, "SPR-1-A-SLOW");
  assert.equal((await startDay(app, ["SPR-1-A-SLOW"])).statusCode, 201);
  const stop = await app.inject({ method: "POST", url: "/api/launch/stop", headers: auth });
  assert.equal(stop.statusCode, 200, stop.body);
  assert.equal(LaunchSchema.parse(stop.json()).status, "stopped");
  const state = LaunchStateSchema.parse((await app.inject({ method: "GET", url: "/api/launch", headers: auth })).json());
  assert.equal(state.launch?.status, "stopped");
  assert.equal((await app.inject({ method: "POST", url: "/api/launch/stop", headers: auth })).statusCode, 409);
});

test("закрытие приложения оставляет день running, новое приложение продолжает его", async (t) => {
  const { make, mkTask, startDay } = await setup(t);
  const app = make();
  await mkTask(app, "SPR-1-A-SLOW");
  assert.equal((await startDay(app, ["SPR-1-A-SLOW"])).statusCode, 201);
  await app.close();

  const app2 = make();
  const state = LaunchStateSchema.parse((await app2.inject({ method: "GET", url: "/api/launch", headers: auth })).json());
  assert.equal(state.launch?.status, "running");
  // исполнитель дня снова работает
  await until(async () => {
    const list = (await app2.inject({ method: "GET", url: "/api/runners", headers: auth })).json() as { alive: boolean }[];
    return list.some((r) => r.alive);
  });
  const stop = await app2.inject({ method: "POST", url: "/api/launch/stop", headers: auth });
  assert.equal(stop.statusCode, 200, stop.body);
});
