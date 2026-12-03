import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { listTasks } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { createPlanner } from "../src/planning/planner.ts";
import { swarmInfo } from "../src/planning/swarm-store.ts";
import {
  CONTRACT_FILE,
  RESULT_DIR,
  SPEC_FILE,
  contractPageTitle,
  orchestraPlanPrompt,
  specPageTitle,
} from "../src/orchestra/result-prompt.ts";

// План из итога чата оркестра на поддельном техлиде: вид task, parallel = 2, result/*.md не становятся задачами.

const MAIN = "SPR-1-ORCH-ADD_EXPORT";
const CONTRACT = "SPR-1-ORCH-ADD_CONTRACT";
const PART = "SPR-1-ORCH-ADD_SCREEN";
const GOAL = "Экспорт отчёта в CSV";
const LONG_GOAL = "я".repeat(100);

function taskFile(id: string, o: { parent?: string; scope: string; depends?: string }): string {
  return [
    "---",
    `id: ${id}`,
    `title: Задача ${id}`,
    ...(o.parent !== undefined ? [`parent: ${o.parent}`] : []),
    "priority: P1",
    `scope: ${o.scope}`,
    `depends_on: ${o.depends ?? ""}`,
    "check:",
    "complexity: normal",
    "---",
    "",
    `# ${id}`,
    "",
    "## Цель",
    `Текст задачи ${id}.`,
    "",
    "## Критерии готовности",
    "- [ ] работает",
    "",
  ].join("\n");
}

const USAGE: Extract<EngineEvent, { type: "usage" }> = {
  type: "usage",
  status: "ok",
  turns: 1,
  input: 1,
  output: 1,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0.01,
  model: "orch-1",
};

function adapter(jobs: EngineJob[]): EngineAdapter {
  return {
    name: "orch",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      jobs.push(job);
      const dir = job.outDir!;
      fs.mkdirSync(path.join(dir, RESULT_DIR), { recursive: true });
      fs.writeFileSync(path.join(dir, RESULT_DIR, SPEC_FILE), "# ТЗ\nтекст\n");
      fs.writeFileSync(path.join(dir, RESULT_DIR, CONTRACT_FILE), "# Контракт\nтекст\n");
      fs.writeFileSync(path.join(dir, `${PART}.md`), taskFile(PART, { parent: MAIN, scope: "web/screen.ts", depends: CONTRACT }));
      fs.writeFileSync(path.join(dir, `${CONTRACT}.md`), taskFile(CONTRACT, { parent: MAIN, scope: "shared/contract.ts" }));
      fs.writeFileSync(path.join(dir, `${MAIN}.md`), taskFile(MAIN, { scope: "-" }));
      fs.writeFileSync(path.join(dir, "SUMMARY.md"), "title: Экспорт CSV\nДобавил.\n");
      yield { type: "text", text: "готово" };
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-orch-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "x\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }), "2026-11-27 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const jobs: EngineJob[] = [];
  const planner = createPlanner({ db, board, bus, engines: { orch: adapter(jobs) }, plansDir: path.join(root, "plans") });
  t.after(async () => {
    await planner.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { db, project: p, jobs, planner };
}

test("заголовки страниц: номер и цель не длиннее 60 символов", () => {
  assert.equal(specPageTitle(7, GOAL), `ТЗ оркестра №7: ${GOAL}`);
  assert.equal(contractPageTitle(7, GOAL), `Контракт оркестра №7: ${GOAL}`);
  assert.equal(specPageTitle(7, LONG_GOAL), `ТЗ оркестра №7: ${"я".repeat(60)}`);
  assert.equal(contractPageTitle(7, `  много   пробелов\nи строка `), "Контракт оркестра №7: много пробелов и строка");
});

test("startOrchestraPlan: план task, parallel 2, черновики созданы, result/*.md не дают ошибок", async (t) => {
  const s = await setup(t);
  const plan = await s.planner.startOrchestraPlan(s.project.id, {
    goal: GOAL,
    prompt: ({ project, dir, sprint, kb }) =>
      orchestraPlanPrompt({
        orchestraId: 7,
        goal: GOAL,
        discussion: "Решили: кнопка «Скачать CSV».",
        chatFile: "/tmp/chat.md",
        project,
        planDir: dir,
        sprint,
        kb,
        parallel: 2,
      }),
  });
  assert.equal(plan.kind, "task");
  await s.planner.idle();

  assert.equal(swarmInfo(s.db, plan.id).parallel, 2);
  const done = getPlan(s.db, plan.id)!;
  assert.equal(done.status, "ready", done.error);
  assert.deepEqual(done.file_errors, []);
  assert.equal(done.error, "");
  assert.deepEqual(
    listTasks(s.db, s.project.id).map((x) => x.id).sort(),
    [CONTRACT, MAIN, PART].sort(),
  );
  assert.ok(listTasks(s.db, s.project.id).every((x) => x.status === "draft"));

  const job = s.jobs[0]!;
  const dir = job.outDir!;
  assert.match(fs.readFileSync(path.join(dir, "TEMPLATE.md"), "utf8"), /^parent:$/m);
  assert.ok(fs.existsSync(path.join(dir, "BOARD.md")));
  assert.ok(job.prompt.includes(`${dir}/${RESULT_DIR}/${SPEC_FILE}`));
  assert.ok(job.prompt.includes(`${dir}/${RESULT_DIR}/${CONTRACT_FILE}`));
  assert.ok(job.prompt.includes("result/SPEC.md"));
  assert.ok(job.prompt.includes("result/CONTRACT.md"));
  assert.ok(job.prompt.includes(`[[${specPageTitle(7, GOAL)}]]`));
  assert.ok(job.prompt.includes(`[[${contractPageTitle(7, GOAL)}]]`));
  assert.match(job.prompt, /РОЙ: эту работу будут делать 2 исполнителей/);
  assert.ok(job.prompt.includes("Решили: кнопка «Скачать CSV»."));
});

test("startOrchestraPlan: явный parallel передаётся в план", async (t) => {
  const s = await setup(t);
  const plan = await s.planner.startOrchestraPlan(s.project.id, { goal: GOAL, parallel: 3, prompt: () => "задание" });
  await s.planner.idle();
  assert.equal(swarmInfo(s.db, plan.id).parallel, 3);
  assert.equal(s.jobs[0]!.prompt.startsWith("задание"), true);
});
