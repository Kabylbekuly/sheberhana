import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";
import { CreateProjectSchema, PassportDraftSchema, PassportSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getProject, insertProject } from "../src/db/projects.ts";
import { listRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { register } from "../src/api/passport.ts";
import type { ApiContext } from "../src/api/context.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";

const WORKFLOW = ["---", "done:", "  - тесты зелёные", "  - итог заполнен", "protected:", "  - .github/", "---", "", "Правила текста.", ""].join("\n");

function git(dir: string, ...args: string[]): void {
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
}

function mkRepo(t: { after: (fn: () => void) => void }, files: Record<string, string> = {}): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-passport-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo\nСервис заметок на Node.\n");
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

function reply(text: string, seen?: { job?: EngineJob }): EngineAdapter {
  return {
    name: "claude",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      if (seen) seen.job = job;
      yield { type: "text", text };
      yield { type: "usage", status: "ok", turns: 1, input: 10, output: 5, cache_read: 0, cache_write: 0, cost_usd: 0.1, model: "m" };
      yield { type: "end", exit_code: 0 };
    },
  };
}

async function setup(t: { after: (fn: () => void) => void }, repo: string, engines: Record<string, EngineAdapter> = {}) {
  const db = openDb(":memory:");
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "npm test", review: false }), "2026-11-30 10:00");
  const app = Fastify();
  registerErrorHandler(app);
  register(app, { db, bus: new EventBus(), engines } as unknown as ApiContext);
  t.after(() => void app.close());
  const get = async (suffix = "") => app.inject({ method: "GET", url: `/api/projects/${project.id}/passport${suffix}` });
  const post = async (suffix: string, payload?: object) => app.inject({ method: "POST", url: `/api/projects/${project.id}/passport${suffix}`, ...(payload ? { payload } : {}) });
  return { db, app, pid: project.id, get, post };
}

function addMerged(db: ReturnType<typeof openDb>, pid: number, id: string, merged: string): void {
  db.prepare(
    "INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, created, updated, merged) VALUES (?, ?, 't', 1, 'SERVER', 'P2', 'done', ?, '2026-11-30 09:00', '2026-11-30 09:00', ?)",
  ).run(pid, id, `task/${id}`, merged);
}

test("сводка паспорта: проект с WORKFLOW.md", async (t) => {
  const s = await setup(t, mkRepo(t, { ".sheberhana/WORKFLOW.md": WORKFLOW }));
  const res = await s.get();
  assert.equal(res.statusCode, 200, res.body);
  const p = PassportSchema.parse(res.json());
  assert.equal(p.name, "demo");
  assert.equal(p.commands.check, "npm test");
  assert.equal(p.workflow.exists, true);
  assert.deepEqual(p.workflow.done, ["тесты зелёные", "итог заполнен"]);
  assert.deepEqual(p.workflow.protected, [".github/"]);
  assert.deepEqual(p.workflow.errors, []);
  assert.equal(p.readiness.total, 6);
  assert.equal(p.has_draft, false);
});

test("сводка паспорта: без WORKFLOW.md и с нечитаемой папкой", async (t) => {
  const s = await setup(t, mkRepo(t));
  const p = PassportSchema.parse((await s.get()).json());
  assert.equal(p.workflow.exists, false);
  assert.deepEqual(p.workflow.done, []);
  assert.deepEqual(p.workflow.protected, []);
  assert.equal(p.freshness.updated, null);
  const missing = await s.app.inject({ method: "GET", url: "/api/projects/999/passport" });
  assert.equal(missing.statusCode, 404);
});

test("passport_updated и счётчик влитых задач с тех пор", async (t) => {
  const s = await setup(t, mkRepo(t));
  addMerged(s.db, s.pid, "SPR-1-A-B", "2026-11-01 10:00");
  let f = PassportSchema.parse((await s.get()).json()).freshness;
  assert.equal(f.updated, null);
  assert.equal(f.merged_since, 1);

  // правка не полей паспорта давность не трогает
  s.db.prepare("UPDATE projects SET check_cmd = 'true' WHERE id = ?").run(s.pid);
  assert.equal(PassportSchema.parse((await s.get()).json()).freshness.updated, null);

  // правка поля паспорта ставит время
  s.db.prepare("UPDATE projects SET goal = 'новая цель' WHERE id = ?").run(s.pid);
  f = PassportSchema.parse((await s.get()).json()).freshness;
  assert.match(f.updated ?? "", /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(f.merged_since, 0);

  // запись того же значения — не правка
  s.db.prepare("UPDATE projects SET passport_updated = '2026-11-10 12:00' WHERE id = ?").run(s.pid);
  s.db.prepare("UPDATE projects SET goal = 'новая цель' WHERE id = ?").run(s.pid);
  assert.equal(PassportSchema.parse((await s.get()).json()).freshness.updated, "2026-11-10 12:00");

  addMerged(s.db, s.pid, "SPR-2-A-B", "2026-11-09 10:00");
  addMerged(s.db, s.pid, "SPR-3-A-B", "2026-11-20 10:00");
  addMerged(s.db, s.pid, "SPR-4-A-B", "2026-11-25 10:00");
  assert.equal(PassportSchema.parse((await s.get()).json()).freshness.merged_since, 2);
});

const GOOD = JSON.stringify({
  description: { value: "Сервис заметок", why: "README" },
  stack: { value: ["Node.js", "SQLite"], why: "манифесты" },
  goal: { value: "Выпустить v0.1", why: "слияния" },
  rules: { value: "Не трогать миграции", why: "CLAUDE.md" },
  done: { value: ["тесты зелёные"], why: "README" },
});

test("черновик: сохраняется, принимаются только выбранные поля, расход пишется в запуски", async (t) => {
  const seen: { job?: EngineJob } = {};
  const s = await setup(t, mkRepo(t, { "CLAUDE.md": "Правило: тесты обязательны.\n", "docs/a.md": "x" }), {
    claude: reply("Вот черновик:\n```json\n" + GOOD + "\n```", seen),
  });
  assert.equal((await s.get("/draft")).statusCode, 404);

  const made = await s.post("/draft");
  assert.equal(made.statusCode, 200, made.body);
  const draft = PassportDraftSchema.parse(made.json());
  assert.equal(draft.goal?.why, "слияния");
  assert.deepEqual(draft.done?.value, ["тесты зелёные"]);
  assert.ok(seen.job);
  assert.ok(seen.job.prompt.includes("Правило: тесты обязательны."));
  assert.ok(seen.job.prompt.includes("docs/"));
  assert.ok(seen.job.prompt.includes("init") === false, "обычные коммиты не идут, только слияния");
  assert.deepEqual(seen.job.allowedCommands, []);
  assert.equal(seen.job.outDir, undefined, "репозиторий только читается");
  const runs = listRuns(s.db, { projectId: s.pid });
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.status, "ok");
  assert.equal(PassportSchema.parse((await s.get()).json()).has_draft, true);

  // сам ничего не применил
  assert.equal(getProject(s.db, s.pid)!.goal, "");
  assert.equal((await s.get("/draft")).statusCode, 200);

  const bad = await s.post("/draft/accept", { fields: ["done"] });
  assert.equal(bad.statusCode, 400);
  const empty = await s.post("/draft/accept", { fields: [] });
  assert.equal(empty.statusCode, 400);

  const ok = await s.post("/draft/accept", { fields: ["description", "stack"] });
  assert.equal(ok.statusCode, 200, ok.body);
  const p = getProject(s.db, s.pid)!;
  assert.equal(p.description, "Сервис заметок");
  assert.deepEqual(p.stack, ["Node.js", "SQLite"]);
  assert.equal(p.goal, "", "невыбранное поле не применено");
  assert.equal(p.rules, "");
  assert.notEqual(PassportSchema.parse(ok.json()).freshness.updated, null);
  assert.equal((await s.get("/draft")).statusCode, 404, "после решения черновика нет");
});

test("черновик: отказ — черновик удалён, проект не тронут", async (t) => {
  const s = await setup(t, mkRepo(t), { claude: reply(GOOD) });
  const made = await s.post("/draft");
  assert.equal(made.statusCode, 200, made.body);
  const del = await s.app.inject({ method: "DELETE", url: `/api/projects/${s.pid}/passport/draft` });
  assert.equal(del.statusCode, 204);
  assert.equal((await s.get("/draft")).statusCode, 404);
  assert.equal(getProject(s.db, s.pid)!.description, "");
  const again = await s.app.inject({ method: "DELETE", url: `/api/projects/${s.pid}/passport/draft` });
  assert.equal(again.statusCode, 404);
});

test("черновик: ответ не JSON — отказ, прежний черновик цел; кривое поле не губит остальные", async (t) => {
  let text = GOOD;
  const engine: EngineAdapter = {
    name: "claude",
    async *run(): AsyncIterable<EngineEvent> {
      yield { type: "text", text };
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m" };
      yield { type: "end", exit_code: 0 };
    },
  };
  const s = await setup(t, mkRepo(t), { claude: engine });
  assert.equal((await s.post("/draft")).statusCode, 200);
  text = "не знаю";
  const res = await s.post("/draft");
  assert.equal(res.statusCode, 400);
  assert.equal((await s.get("/draft")).statusCode, 200, "прежний черновик остался");
  text = JSON.stringify({ description: { value: "ок", why: "r" }, goal: { value: "", why: "r" }, stack: "ложь" });
  const part = PassportDraftSchema.parse((await s.post("/draft")).json());
  assert.equal(part.description?.value, "ок");
  assert.equal(part.goal, undefined);
  assert.equal(part.stack, undefined);
});
