import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema, KB_OWNER } from "@sheberhana/shared";
import type { Agent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent } from "../src/db/agents.ts";
import { insertPage } from "../src/db/kb.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { kbOutDir } from "../src/kb/upkeep.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

const START = "2000-01-01 00:00:00";

function recordingAdapter(jobs: EngineJob[]): EngineAdapter {
  const fake = createFakeAdapter({ delayMs: 5 });
  return {
    name: "fake",
    run(job) {
      jobs.push(job);
      return fake.run(job);
    },
  };
}

async function setup(t: { after: (fn: () => void) => void }, withPage: boolean) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-kbrun-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);

  const db = openDb(":memory:");
  const p = insertProject(
    db,
    CreateProjectSchema.parse({ name: "demo", path: repo, check: "! grep -q bad shared.txt", commands: ["npm test"] }),
    "2026-11-25 10:00",
  );
  if (withPage) {
    insertPage(db, {
      project_id: p.id,
      parent_id: null,
      kind: "requirements",
      title: "Требования",
      body: "Текст",
      position: 0,
      author: KB_OWNER,
      author_kind: "owner",
      created: "2026-11-26 10:00:00",
    });
  }
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "one", scope: ["src/one/"] }));
  const lines: string[] = [];
  const jobs: EngineJob[] = [];
  const agent = (a: Partial<Omit<Agent, "id">> & { name: string; role: Agent["role"] }): Agent =>
    insertAgent(db, { engine: "fake", allowed_commands: [], ...a });
  const opts = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
    db,
    board,
    bus,
    projectId: p.id,
    name: extra.agent?.name ?? "w1",
    engine: "fake",
    engines: { fake: recordingAdapter(jobs) },
    review: false,
    budget: {},
    runStart: START,
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    log: (l) => lines.push(l),
    ...extra,
  });
  return { repo, db, pid: p.id, jobs, agent, opts, lines };
}

test("проект со страницей: задания исполнителя и проверяющего содержат путь и оглавление и кончаются инструкцией", async (t) => {
  const s = await setup(t, true);
  const w = s.agent({ name: "builder", role: "worker", instruction: "Пиши коротко." });
  await runWorker(s.opts({ agent: w, review: true }));
  const j = s.agent({ name: "judge", role: "reviewer", instruction: "Смотри тесты." });
  await runWorker(s.opts({ agent: j, review: true }));
  assert.deepEqual(s.jobs.map((x) => x.role), ["worker", "reviewer"]);
  for (const job of s.jobs) {
    const dir = path.join(path.dirname(job.taskFile!), "kb", "SPR-1-A-ONE");
    assert.equal(job.kbDir, dir);
    assert.ok(job.prompt.includes("База знаний проекта (только чтение, не меняй эти файлы): " + dir), job.role);
    assert.ok(job.prompt.includes("- [Требования](page-1.md) — требования · версия 1"), job.role);
    assert.ok(job.prompt.endsWith(`\n\nИнструкция агента «${job.agent}»:\n${job.role === "worker" ? "Пиши коротко." : "Смотри тесты."}`), job.role);
  }
  assert.ok(fs.existsSync(path.join(s.jobs[0]!.kbDir!, "INDEX.md")));
});

test("задание исполнителя: первыми страницы по scope, папка kb-out создана; у проверяющего блока kb-out нет", async (t) => {
  const s = await setup(t, true);
  const own = insertPage(s.db, {
    project_id: s.pid, parent_id: null, kind: "free", title: "Модуль one", body: "Текст", position: 1,
    author: KB_OWNER, author_kind: "owner", created: "2026-11-26 10:00:00", sources: ["src/one/x.ts"],
  });
  await runWorker(s.opts({ agent: s.agent({ name: "builder", role: "worker" }), review: true }));
  await runWorker(s.opts({ agent: s.agent({ name: "judge", role: "reviewer" }), review: true }));
  const [worker, reviewer] = s.jobs;
  assert.ok(worker && reviewer);
  const first = worker.prompt.indexOf("Сначала прочитай страницы по твоей задаче:");
  assert.ok(first >= 0, worker.prompt);
  assert.ok(first < worker.prompt.indexOf(`[Модуль one](page-${own.id}.md)`));
  assert.ok(worker.prompt.indexOf(`[Модуль one]`) < worker.prompt.indexOf("Остальные страницы (оглавление):"));
  assert.ok(worker.prompt.indexOf("Остальные страницы (оглавление):") < worker.prompt.indexOf("[Требования]"));
  const out = kbOutDir(s.repo, "SPR-1-A-ONE");
  assert.ok(worker.prompt.includes(`положи её новую версию в ${out}/<id-страницы>.md`));
  assert.ok(fs.statSync(out).isDirectory());
  assert.ok(!reviewer.prompt.includes("kb-out"));
});

test("проект без страниц: блока нет, kbDir не ставится, папка не создаётся", async (t) => {
  const s = await setup(t, false);
  await runWorker(s.opts());
  const job = s.jobs[0]!;
  assert.equal(job.kbDir, undefined);
  assert.ok(!job.prompt.includes("База знаний"));
  assert.ok(!fs.existsSync(path.join(path.dirname(job.taskFile!), "kb")));
});
