// Первый запуск целиком: «Попробовать на демо-проекте» → исполнитель берёт пробную задачу → проверка `node --test`
// → слияние в main. Вместо claude — агент-подделка, который правда дописывает titleCase с тестом и закрывает задачу
// так, как велит файл задачи. Всё остальное — настоящее: сервис, цикл исполнителя, проверка и очередь слияния.
import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DemoProjectResultSchema, TaskDetailSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { worktreeBase } from "../src/git/worktree.ts";
import { DEMO_TASK_ID } from "../src/projects/demo.ts";

const TOKEN = "demo-scenario-token";

const TITLE_CASE = `
/** "hello wORLD" → "Hello World": every word capitalised, the rest lower case. */
export function titleCase(s) {
  return s.replace(/\\S+/g, (w) => w[0].toUpperCase() + w.slice(1).toLowerCase());
}
`;

const TITLE_CASE_TEST = `
test("titleCase capitalises every word", () => {
  assert.equal(titleCase("hello wORLD"), "Hello World");
  assert.equal(titleCase(""), "");
});
`;

const USAGE: EngineEvent = {
  type: "usage",
  status: "ok",
  turns: 3,
  input: 10,
  output: 5,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0.01,
  model: "demo-agent",
};

/** Агент, который делает пробную задачу как надо: код и тест в scope, коммит, отчёт в файле задачи, done. */
function demoAgent(jobs: EngineJob[], errors: string[]): EngineAdapter {
  return {
    name: "claude",
    probe: () => Promise.resolve({ installed: true, version: "demo" }),
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      jobs.push(job);
      if (job.taskId === DEMO_TASK_ID && job.role !== "reviewer") {
        fs.appendFileSync(path.join(job.cwd, "src/text.js"), TITLE_CASE);
        const testFile = path.join(job.cwd, "test/text.test.js");
        const tests = fs.readFileSync(testFile, "utf8").replace("import { squish }", "import { squish, titleCase }");
        fs.writeFileSync(testFile, tests + TITLE_CASE_TEST);
        execFileSync("git", ["add", "-A"], { cwd: job.cwd });
        execFileSync("git", ["commit", "-q", "-m", "Add titleCase with a test"], { cwd: job.cwd });
        const file = job.taskFile!;
        const body = fs.readFileSync(file, "utf8").replaceAll("- [ ]", "- [x]").replace(/(## Итог[^\n]*\n)<!--[^]*?-->/, "$1Добавлена titleCase и тест к ней.");
        fs.writeFileSync(file, body);
        const r = await job.session.done();
        if (!r.ok) errors.push(r.message);
        yield { type: "text", text: "сделано" };
      }
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("демо целиком: кнопка → агент берёт пробную задачу → node --test → влито в main", { timeout: 90_000 }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-demo-e2e-")));
  const base = path.join(root, "sheberhana-demo");
  const prev = process.env.SHEBERHANA_DEMO_DIR;
  process.env.SHEBERHANA_DEMO_DIR = base;
  const jobs: EngineJob[] = [];
  const errors: string[] = [];
  const db = openDb(":memory:");
  const app = buildApp({
    db,
    token: TOKEN,
    version: "test",
    engines: { claude: demoAgent(jobs, errors) },
    pollMs: 50,
    logsDir: path.join(root, "logs"),
    afterClose: () => db.close(),
  });
  t.after(async () => {
    await app.close();
    if (prev === undefined) delete process.env.SHEBERHANA_DEMO_DIR;
    else process.env.SHEBERHANA_DEMO_DIR = prev;
    fs.rmSync(worktreeBase(base), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const api = async (method: "GET" | "POST", url: string, payload?: object) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}` }, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.json() };
  };

  const started = await api("POST", "/api/projects/demo", { lang: "en" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const demo = DemoProjectResultSchema.parse(started.body);
  assert.ok(demo.runner, `исполнитель не запущен: ${demo.warning}`);

  const url = `/api/projects/${demo.project.id}/tasks/${DEMO_TASK_ID}`;
  const t0 = Date.now();
  let task = TaskDetailSchema.parse((await api("GET", url)).body);
  while (!(task.status === "done" && task.merged) && Date.now() - t0 < 60_000) {
    await sleep(25);
    task =TaskDetailSchema.parse((await api("GET", url)).body);
  }
  assert.deepEqual(errors, [], "done агента отказал");
  assert.equal(task.status, "done", JSON.stringify(task.events.map((e) => e.text)));
  assert.ok(task.merged, "не влита");
  const work = jobs.filter((j) => j.taskId === DEMO_TASK_ID && j.role !== "reviewer");
  assert.ok(work.length >= 1);
  // настоящий агент отмечает «node --test проходит», только прогнав её сам: в задании она должна быть разрешена
  assert.match(work[0]!.prompt, /проверяй себя командой из поля check задачи: node --test/);

  // в main — работа агента, и проверка проекта на main проходит
  execFileSync("git", ["checkout", "-q", "main"], { cwd: base });
  assert.match(fs.readFileSync(path.join(base, "src/text.js"), "utf8"), /export function titleCase/);
  assert.match(execFileSync("git", ["log", "--format=%s", "main"], { cwd: base, encoding: "utf8" }), /Add titleCase with a test/);
  execFileSync(process.execPath, ["--test"], { cwd: base, stdio: "pipe", env: { ...process.env, NODE_TEST_CONTEXT: "" } });
});
