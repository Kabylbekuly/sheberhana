import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreatePlanSchema, CreateProjectSchema, KB_OWNER } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getPlan, listPlansByStatus, runningPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { listQuestions } from "../src/db/kb.ts";
import { listPlanTasks } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { acceptProposal, listPlanProposals } from "../src/kb/proposals.ts";
import { ensureStarterPages } from "../src/kb/starter.ts";
import { createPlanner } from "../src/planning/planner.ts";

type T = { after: (fn: () => void | Promise<void>) => void };
type Db = ReturnType<typeof openDb>;

async function setup(t: T, engines: Record<string, EngineAdapter>, before?: (db: Db, pid: number) => void) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-plankb-")));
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
  return { db, pid: p.id, planner, bus };
}

const goal = (g: string) => CreatePlanSchema.parse({ goal: g });

const GOOD = [
  "---",
  "id: SPR-7-SERVER-ADD_GOOD",
  "title: Хорошая",
  "priority: P1",
  "scope: a.ts",
  "---",
  "",
  "# SPR-7-SERVER-ADD_GOOD — Хорошая",
  "",
  "## Цель",
  "Сделать.",
  "",
].join("\n");

interface Seen {
  job?: EngineJob;
  index?: string;
  reqFile?: string;
}

/** lead: читает выгрузку, пишет задачу, правку «Требований», новую страницу и кривой файл в kb/. */
function kbLead(seen: Seen): EngineAdapter {
  return {
    name: "kblead",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      seen.job = job;
      const out = job.outDir!;
      if (job.kbDir) {
        seen.index = fs.readFileSync(path.join(job.kbDir, "INDEX.md"), "utf8");
        const req = fs.readdirSync(job.kbDir).find((f) => {
          return f.startsWith("page-") && /kind: requirements/.test(fs.readFileSync(path.join(job.kbDir!, f), "utf8"));
        })!;
        seen.reqFile = req;
        const text = fs.readFileSync(path.join(job.kbDir, req), "utf8");
        fs.mkdirSync(path.join(out, "kb"), { recursive: true });
        fs.writeFileSync(path.join(out, "kb", "req.md"), `${text}- Работает без сети\n- Хранит данные локально\n`);
        fs.writeFileSync(path.join(out, "kb", "glossary.md"), "---\ntitle: Глоссарий\n---\nПлан — набор черновиков\n");
        fs.writeFileSync(path.join(out, "kb", "bad.md"), "без шапки\n");
      }
      fs.writeFileSync(path.join(out, "SPR-7-SERVER-ADD_GOOD.md"), GOOD);
      fs.writeFileSync(path.join(out, "QUESTIONS.md"), "# Вопросы\n- Нужна ли синхронизация?\n");
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m" };
      yield { type: "end", exit_code: 0 };
    },
  };
}

test("lead видит выгрузку knowledge/, правки из kb/ становятся предложениями плана", async (t) => {
  const seen: Seen = {};
  const s = await setup(t, { kblead: kbLead(seen) }, (db, pid) => {
    ensureStarterPages(db, pid, { name: KB_OWNER, kind: "owner" });
  });
  const p0 = await s.planner.start(s.pid, goal("цель"));
  const dir = s.planner.planDir(p0.id);
  await s.planner.idle();

  assert.ok(seen.job);
  assert.equal(seen.job.kbDir, path.join(dir, "knowledge"));
  assert.match(seen.index!, /Требования/);
  assert.ok(seen.job.prompt.includes(path.join(dir, "kb")));
  assert.ok(seen.job.prompt.includes(path.join(dir, "knowledge", "INDEX.md")));
  assert.ok(seen.job.prompt.includes("[[Заголовок страницы]]"));
  assert.ok(fs.existsSync(path.join(dir, "knowledge", "INDEX.md")));

  const plan = getPlan(s.db, p0.id)!;
  assert.equal(plan.status, "ready", plan.error);
  assert.deepEqual(listPlanTasks(s.db, s.pid, plan.id).map((x) => x.id), ["SPR-7-SERVER-ADD_GOOD"]);
  assert.deepEqual(plan.file_errors.map((e) => e.file), ["kb/bad.md"]);

  const props = listPlanProposals(s.db, plan.id);
  assert.deepEqual(props.map((p) => p.file), ["kb/glossary.md", "kb/req.md"]);
  const req = props.find((p) => p.file === "kb/req.md")!;
  assert.equal(req.status, "pending");
  assert.equal(req.kind, "requirements");
  assert.equal(req.stale, false);
  assert.deepEqual(
    req.diff.filter((d) => d.op === "add").map((d) => d.text),
    ["- Работает без сети", "- Хранит данные локально"],
  );

  const decided = acceptProposal(s.db, s.pid, req.id);
  assert.equal(decided.page!.version, 2);
  assert.equal(decided.page!.updated_by, "lead");
  assert.equal(decided.page!.updated_by_kind, "agent");

  const qs = listQuestions(s.db, s.pid);
  assert.deepEqual(qs.map((q) => [q.text, q.plan_id, q.asked_by, q.status]), [["Нужна ли синхронизация?", plan.id, "lead", "open"]]);
});

test("пустая база: выгрузки нет, kbDir не задан, задание предлагает первые страницы", async (t) => {
  const seen: Seen = {};
  const s = await setup(t, { kblead: kbLead(seen) });
  const p0 = await s.planner.start(s.pid, goal("цель"));
  const dir = s.planner.planDir(p0.id);
  await s.planner.idle();
  assert.equal(seen.job!.kbDir, undefined);
  assert.match(seen.job!.prompt, /пуста/);
  assert.ok(seen.job!.prompt.includes(path.join(dir, "kb")));
  assert.ok(!fs.existsSync(path.join(dir, "knowledge")));
  assert.equal(getPlan(s.db, p0.id)!.status, "ready");
  assert.deepEqual(listPlanProposals(s.db, p0.id), []);
});

test("поддельный lead: вопрос из QUESTIONS.md записан с plan_id и asked_by = lead", async (t) => {
  const s = await setup(t, { fake: createFakeAdapter({ delayMs: 1 }) });
  const p0 = await s.planner.start(s.pid, goal("Сделать два файла"));
  await s.planner.idle();
  const plan = getPlan(s.db, p0.id)!;
  assert.equal(plan.status, "ready", plan.error);
  assert.match(plan.questions, /fake-a\.txt/);
  const qs = listQuestions(s.db, s.pid, "open");
  assert.equal(qs.length, 1);
  assert.equal(qs[0]!.text, "Какой текст положить в fake-a.txt?");
  assert.equal(qs[0]!.plan_id, plan.id);
  assert.equal(qs[0]!.asked_by, "lead");
});

/** Заглушка сбоя setPlanParallel: триггер отклоняет запись parallel в plans. */
function failParallel(db: Db): void {
  db.exec("CREATE TRIGGER stub_parallel BEFORE UPDATE OF parallel ON plans BEGIN SELECT RAISE(ABORT, 'заглушка: parallel'); END");
}

test("сбой setPlanParallel после insertPlan: план failed с причиной, lead не запущен, новый план не заблокирован", async (t) => {
  const seen: Seen = {};
  const s = await setup(t, { kblead: kbLead(seen) });
  failParallel(s.db);
  await assert.rejects(s.planner.startQuickTask(s.pid, { text: "рой", parallel: 3 }), /заглушка: parallel/);
  const [plan] = listPlansByStatus(s.db, ["failed"], s.pid);
  assert.ok(plan);
  assert.equal(plan.project_id, s.pid);
  assert.equal(plan.error, "не удалось подготовить план: заглушка: parallel");
  assert.equal(runningPlan(s.db, s.pid), undefined);
  assert.equal(seen.job, undefined);

  s.db.exec("DROP TRIGGER stub_parallel");
  const next = await s.planner.start(s.pid, goal("цель"));
  await s.planner.idle();
  assert.equal(getPlan(s.db, next.id)!.status, "ready");
});

test("сбой emitPlan в catch подготовки не подменяет исходную ошибку; план failed с текстом «не удалось подготовить план»", async (t) => {
  const s = await setup(t, { kblead: kbLead({}) });
  failParallel(s.db);
  const emitted: string[] = [];
  const emit = s.bus.emit.bind(s.bus);
  s.bus.emit = (e) => {
    if (e.type === "plan.changed") {
      emitted.push(e.plan.status);
      throw new Error("заглушка: emit");
    }
    emit(e);
  };
  t.after(() => {
    s.bus.emit = emit;
  });
  await assert.rejects(s.planner.startQuickTask(s.pid, { text: "рой", parallel: 2 }), (e: unknown) => {
    return e instanceof Error && e.message === "заглушка: parallel";
  });
  assert.deepEqual(emitted, ["failed"]);
  const [plan] = listPlansByStatus(s.db, ["failed"], s.pid);
  assert.ok(plan);
  assert.equal(plan.error, "не удалось подготовить план: заглушка: parallel");
  assert.equal(runningPlan(s.db, s.pid), undefined);
});
