import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema, RunnerSchema, StopAllResultSchema } from "@sheberhana/shared";
import { z } from "zod";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { runningRuns } from "../src/db/runs.ts";
import { buildApp } from "../src/api/app.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { gitOk } from "../src/git/exec.ts";

const TOKEN = "t".repeat(32);
const auth = { authorization: `Bearer ${TOKEN}` };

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

async function until(cond: () => boolean, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("GET /api/runners и POST /api/runners/stop: токен, схемы, остановка всех", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-runners-all-")));
  const db = openDb(":memory:");
  const pids: number[] = [];
  for (const name of ["demo", "other"]) {
    pids.push(
      insertProject(
        db,
        CreateProjectSchema.parse({ name, path: await mkRepo(root, name), check: "true", review: false }),
        "2026-11-25 10:00",
      ).id,
    );
  }
  const fake = createFakeAdapter({ delayMs: 10 });
  const app = buildApp({ db, token: TOKEN, version: "1.0.0", engines: { fake, claude: fake }, pollMs: 20 });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  assert.equal((await app.inject({ method: "GET", url: "/api/runners" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/runners/stop" })).statusCode, 401);

  for (const [i, pid] of pids.entries()) {
    const id = `SPR-1-${i === 0 ? "A" : "B"}-SLOW`;
    const c = await app.inject({
      method: "POST",
      url: `/api/projects/${pid}/tasks`,
      headers: auth,
      payload: CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }),
    });
    assert.equal(c.statusCode, 201, c.body);
    const r = await app.inject({ method: "POST", url: `/api/projects/${pid}/runners`, headers: auth, payload: { count: 1 } });
    assert.equal(r.statusCode, 201, r.body);
  }
  await until(() => pids.every((pid) => runningRuns(db, pid).length === 1));

  const got = await app.inject({ method: "GET", url: "/api/runners", headers: auth });
  assert.equal(got.statusCode, 200);
  const list = z.array(RunnerSchema).parse(got.json());
  assert.equal(list.length, 2);
  assert.ok(list.every((r) => r.alive && r.since !== undefined));
  // прежний маршрут по проекту не затронут и тоже отдаёт since
  const one = z.array(RunnerSchema).parse((await app.inject({ method: "GET", url: `/api/projects/${pids[0]}/runners`, headers: auth })).json());
  assert.equal(one.length, 1);
  assert.ok(one[0]!.since);

  const stop = await app.inject({ method: "POST", url: "/api/runners/stop", headers: auth });
  assert.equal(stop.statusCode, 200, stop.body);
  const res = StopAllResultSchema.parse(stop.json());
  assert.deepEqual(res.stopped.map((x) => x.project_id).sort(), [...pids].sort());

  const after = z.array(RunnerSchema).parse((await app.inject({ method: "GET", url: "/api/runners", headers: auth })).json());
  assert.deepEqual(after, []);
  const again = StopAllResultSchema.parse((await app.inject({ method: "POST", url: "/api/runners/stop", headers: auth })).json());
  assert.deepEqual(again.stopped, []);
});
