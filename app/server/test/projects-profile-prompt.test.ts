import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema, KB_OWNER } from "@sheberhana/shared";
import type { Project } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { insertPage } from "../src/db/kb.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { leadPrompt } from "../src/planning/prompt.ts";
import { projectProfileBlock } from "../src/projects/profile.ts";
import { reviewPrompt, runWorker, workerPrompt } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

const base = {
  id: 1,
  name: "Демо",
  path: "/repo/demo",
  main_branch: "main",
  check: "npm test",
  setup: "",
  conflict_zones: [],
  commands: [],
  review: false,
  auto_merge: false,
  created: "2026-11-26 10:00",
} satisfies Project;

const full: Project = {
  ...base,
  description: "Доска задач для моделей.",
  stack: ["TypeScript", "SQLite"],
  goal: "Паспорт проекта.",
  rules: "Новый пакет — только задачей, где он назван.",
  links: [{ label: "сайт", url: "https://example.com/secret-link" }],
};

test("projectProfileBlock: все поля, ссылок нет", () => {
  const b = projectProfileBlock(full);
  assert.ok(b.startsWith("О проекте «Демо»:"));
  assert.ok(b.includes("Описание: Доска задач для моделей."));
  assert.ok(b.includes("Стек: TypeScript, SQLite"));
  assert.ok(b.includes("Текущая цель: Паспорт проекта."));
  assert.ok(b.includes("Новый пакет — только задачей, где он назван."));
  assert.ok(!b.includes("example.com"));
  assert.ok(!b.includes("сайт"));
});

test("projectProfileBlock: пустые поля пропускаются, пустой паспорт — пустая строка", () => {
  assert.equal(projectProfileBlock(base), "");
  assert.equal(projectProfileBlock({ ...base, description: "  ", stack: [" "], goal: "", rules: "\n" }), "");
  const only = projectProfileBlock({ ...base, description: "Описание.", rules: "Правило." });
  assert.ok(only.includes("Описание."));
  assert.ok(only.includes("Правило."));
  assert.ok(!only.includes("Стек:"));
  assert.ok(!only.includes("Текущая цель:"));
});

const job: EngineJob = {
  role: "worker",
  agent: "dev-1",
  taskId: "SPR-1-A-ONE",
  taskFile: "/t/SPR-1-A-ONE.md",
  cwd: "/wt",
  prompt: "",
  maxTurns: 10,
  mainBranch: "main",
  allowedCommands: ["npm test"],
} as unknown as EngineJob;

test("пустой паспорт: задания исполнителя и проверяющего прежние символ в символ", () => {
  const empty = projectProfileBlock(base);
  assert.equal(workerPrompt(job, "help", "npm test", "KB", empty), workerPrompt(job, "help", "npm test", "KB"));
  assert.equal(reviewPrompt(job, "help", "dev-2", "KB", empty), reviewPrompt(job, "help", "dev-2", "KB"));
});

test("leadPrompt: пустой паспорт — прежнее задание; заполненный — блок перед базой знаний", () => {
  const o = { goal: "цель", planDir: "/plan", sprint: 3, kb: { dir: "/kb", toc: "- стр" } };
  assert.equal(leadPrompt({ ...o, project: base }), leadPrompt({ ...o, project: { ...base, description: "", stack: [] } }));
  const p = leadPrompt({ ...o, project: full });
  const at = p.indexOf("О проекте «Демо»:");
  assert.ok(at > 0);
  assert.ok(at < p.indexOf("БАЗА ЗНАНИЙ ПРОЕКТА"));
  assert.ok(p.includes("Новый пакет — только задачей, где он назван."));
  assert.ok(!p.includes("example.com"));
  // без абзаца о базе знаний — блок перед «Потом изучи»
  const noKb = leadPrompt({ goal: "цель", planDir: "/plan", sprint: 3, project: full });
  assert.ok(noKb.indexOf("О проекте") < noKb.indexOf("Потом изучи"));
});

function recordingAdapter(jobs: EngineJob[]): EngineAdapter {
  const fake = createFakeAdapter({ delayMs: 5 });
  return {
    name: "fake",
    run(j) {
      jobs.push(j);
      return fake.run(j);
    },
  };
}

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-profile-")));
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
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-11-26 10:00");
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
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "one", scope: ["src/one/"] }));
  const jobs: EngineJob[] = [];
  const opts = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
    db,
    board,
    bus,
    projectId: p.id,
    name: "w1",
    engine: "fake",
    engines: { fake: recordingAdapter(jobs) },
    review: true,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    log: () => {},
    ...extra,
  });
  return { db, pid: p.id, jobs, opts };
}

test("задание исполнителя и проверяющего: «О проекте» раньше базы знаний", async (t) => {
  const s = await setup(t);
  updateProject(s.db, s.pid, { description: "Доска задач.", rules: "Не трогай миграции." });
  await runWorker(s.opts());
  await runWorker(s.opts({ name: "r1" }));
  assert.deepEqual(s.jobs.map((j) => j.role), ["worker", "reviewer"]);
  for (const j of s.jobs) {
    const at = j.prompt.indexOf("О проекте «demo»:");
    assert.ok(at > 0, j.role);
    assert.ok(j.prompt.includes("Описание: Доска задач."), j.role);
    assert.ok(j.prompt.includes("Не трогай миграции."), j.role);
    assert.ok(at < j.prompt.indexOf("База знаний проекта"), j.role);
  }
});

test("пустой паспорт: в задании исполнителя блока нет", async (t) => {
  const s = await setup(t);
  await runWorker(s.opts({ review: false }));
  const j = s.jobs[0]!;
  assert.ok(!j.prompt.includes("О проекте"));
  assert.ok(j.prompt.includes("База знаний проекта"));
});
