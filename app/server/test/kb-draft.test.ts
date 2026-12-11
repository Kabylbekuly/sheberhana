import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, KB_OWNER, KbDraftRequestSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { listPages, listQuestions } from "../src/db/kb.ts";
import { listTasks } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { kbDraftPrompt } from "../src/kb/draft.ts";
import { listPlanProposals } from "../src/kb/proposals.ts";
import { ensureStarterPages } from "../src/kb/starter.ts";
import { createPlanner } from "../src/planning/planner.ts";

type T = { after: (fn: () => void | Promise<void>) => void };
type Db = ReturnType<typeof openDb>;

async function setup(t: T, engines: Record<string, EngineAdapter>, before?: (db: Db, pid: number) => void) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-kbdraft-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }), "2026-11-26 10:00");
  before?.(db, p.id);
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const planner = createPlanner({ db, board, bus, engines, plansDir: path.join(root, "plans") });
  t.after(async () => {
    await planner.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { db, pid: p.id, planner };
}

const idea = (text: string) => KbDraftRequestSchema.parse({ idea: text });
const starter = (db: Db, pid: number) => void ensureStarterPages(db, pid, { name: KB_OWNER, kind: "owner" });

const TASK = ["---", "id: SPR-7-SERVER-ADD_GOOD", "title: Хорошая", "scope: a.ts", "---", "", "## Цель", "Сделать.", ""].join("\n");

interface Seen {
  job?: EngineJob;
  files?: string[];
}

/** lead черновика: правит три стартовые страницы в kb/, пишет два вопроса, итог и (лишний) файл задачи. */
function draftLead(seen: Seen, write = true): EngineAdapter {
  return {
    name: "draft",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      seen.job = job;
      const out = job.outDir!;
      seen.files = fs.readdirSync(out).sort();
      if (write && job.kbDir) {
        fs.mkdirSync(path.join(out, "kb"), { recursive: true });
        const byKind = (kind: string) =>
          fs.readdirSync(job.kbDir!).find((f) => f.startsWith("page-") && fs.readFileSync(path.join(job.kbDir!, f), "utf8").includes(`kind: ${kind}\n`))!;
        for (const [kind, body] of [
          ["overview", "Сервис заметок для врачей.\n"],
          ["requirements", "- Работает без сети\n"],
          ["decisions", "- SQLite — данные локально\n"],
        ] as const) {
          const text = fs.readFileSync(path.join(job.kbDir, byKind(kind)), "utf8");
          const head = text.slice(0, text.indexOf("---", 4) + 4);
          fs.writeFileSync(path.join(out, "kb", `${kind}.md`), `${head}${body}`);
        }
      }
      fs.writeFileSync(path.join(out, "SPR-7-SERVER-ADD_GOOD.md"), TASK);
      fs.writeFileSync(path.join(out, "QUESTIONS.md"), "- Нужна ли синхронизация?\n- Кто платит?\n");
      fs.writeFileSync(path.join(out, "SUMMARY.md"), "Записал три страницы.\n");
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m" };
      yield { type: "end", exit_code: 0 };
    },
  };
}

test("черновик: план kb_draft, выгрузка есть, три предложения и два вопроса, страницы не изменились, задачи не созданы", async (t) => {
  const seen: Seen = {};
  const s = await setup(t, { draft: draftLead(seen) }, starter);
  const before = listPages(s.db, s.pid, { deleted: false });
  const p0 = await s.planner.startKbDraft(s.pid, idea("Заметки для врачей"));
  assert.equal(p0.kind, "kb_draft");
  assert.equal(p0.status, "running");
  assert.equal(p0.goal, "Заметки для врачей");
  const dir = s.planner.planDir(p0.id);
  await s.planner.idle();

  assert.ok(seen.job);
  assert.equal(seen.job.kbDir, path.join(dir, "knowledge"));
  assert.deepEqual(seen.files, ["knowledge"]);
  assert.ok(seen.job.prompt.includes(path.join(dir, "kb")));
  assert.ok(seen.job.prompt.includes("Заметки для врачей"));

  const plan = getPlan(s.db, p0.id)!;
  assert.equal(plan.status, "ready", plan.error);
  assert.equal(plan.error, "");
  assert.deepEqual(plan.file_errors, []);
  assert.match(plan.summary, /три страницы/);
  assert.equal(listTasks(s.db, s.pid).length, 0);

  const props = listPlanProposals(s.db, plan.id);
  assert.equal(props.length, 3);
  for (const p of props) assert.equal(p.status, "pending");
  assert.deepEqual(props.map((p) => p.kind).sort(), ["decisions", "overview", "requirements"]);

  const qs = listQuestions(s.db, s.pid, "open");
  assert.deepEqual(qs.map((q) => [q.text, q.plan_id]), [
    ["Нужна ли синхронизация?", plan.id],
    ["Кто платит?", plan.id],
  ]);
  assert.deepEqual(listPages(s.db, s.pid, { deleted: false }), before);
});

test("черновик без kb/ — failed с причиной", async (t) => {
  const s = await setup(t, { draft: draftLead({}, false) }, starter);
  const p0 = await s.planner.startKbDraft(s.pid, idea("идея"));
  await s.planner.idle();
  const plan = getPlan(s.db, p0.id)!;
  assert.equal(plan.status, "failed");
  assert.match(plan.error, /lead не предложил ни одной страницы/);
  assert.equal(listTasks(s.db, s.pid).length, 0);
});

test("три плана идут, четвёртый — conflict с номерами идущих (и черновик, и обычный)", async (t) => {
  const s = await setup(t, { fake: createFakeAdapter({ delayMs: 5 }) });
  const a = await s.planner.startKbDraft(s.pid, idea("FAKE_PLAN_SLOW a"));
  const b = await s.planner.startKbDraft(s.pid, idea("FAKE_PLAN_SLOW b"));
  const c = await s.planner.start(s.pid, { goal: "FAKE_PLAN_SLOW c" });
  const conflict = (e: unknown) =>
    e instanceof BoardError && e.code === "conflict" && e.message === `в проекте уже идут 3 плана (№${a.id}, №${b.id}, №${c.id})`;
  await assert.rejects(s.planner.startKbDraft(s.pid, idea("ещё")), conflict);
  await assert.rejects(s.planner.start(s.pid, { goal: "ещё" }), conflict);
  for (const p of [a, b, c]) await s.planner.stop(s.pid, p.id);
});

test("kbDraftPrompt: путь kb/, без файлов задач; пустая база — новые страницы с title/kind", () => {
  const project = { name: "demo", path: "/repo", main_branch: "main" } as Parameters<typeof kbDraftPrompt>[0]["project"];
  const withKb = kbDraftPrompt({ idea: "идея", project, planDir: "/plans/5", kb: { dir: "/plans/5/knowledge", toc: "- [Что строим](page-1.md)" } });
  assert.ok(withKb.includes("/plans/5/kb"));
  assert.ok(withKb.includes("/plans/5/QUESTIONS.md"));
  assert.ok(withKb.includes("/plans/5/SUMMARY.md"));
  assert.ok(withKb.includes("/plans/5/knowledge/INDEX.md"));
  assert.ok(withKb.includes("page-<id>.md"));
  for (const bad of ["TEMPLATE.md", "BOARD.md", "<ID>.md", "SPR-"]) assert.ok(!withKb.includes(bad), bad);
  assert.match(withKb, /задачи ты НЕ пишешь/i);

  const empty = kbDraftPrompt({ idea: "идея", project, planDir: "/plans/5", kb: null });
  assert.match(empty, /Страниц в базе знаний пока нет/);
  assert.match(empty, /kind: requirements/);
  assert.ok(!empty.includes("knowledge"));
});
