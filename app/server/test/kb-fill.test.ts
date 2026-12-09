import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, KbFillRequestSchema, kbFillSection } from "@sheberhana/shared";
import type { EngineEvent, KbFillSectionKey } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getPlan, insertPlan, listPlansByStatus, runningPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { listPages } from "../src/db/kb.ts";
import { getRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { KB_FILL_TYPICAL_TOKENS, estimateKbFill, kbFillPrompt } from "../src/kb/fill.ts";
import { acceptAllProposals, listPlanProposals } from "../src/kb/proposals.ts";
import { createPlanner } from "../src/planning/planner.ts";
import { fillInfo, setPlanFill } from "../src/planning/fill-store.ts";

type T = { after: (fn: () => void | Promise<void>) => void };

const NOW = "2026-11-28 10:00:00";

async function setup(t: T, engines: Record<string, EngineAdapter>, project: object = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-kbfill-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false, ...project }), "2026-11-28 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const mk = () => createPlanner({ db, board, bus, engines, plansDir: path.join(root, "plans") });
  const planner = mk();
  t.after(async () => {
    await planner.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { db, pid: p.id, planner, mk, repo };
}

interface Seen {
  jobs: EngineJob[];
  live: number;
  max: number;
}

/** Ключ раздела запуска — имя его папки `<plansDir>/<plan>/<key>`. */
const sectionKey = (job: EngineJob) => path.basename(job.outDir!);

/** Ждёт условия (а не фиксированную паузу): под нагрузкой CPU события приходят позже. */
async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`не дождались: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Роль раздела: ждёт `ms` (и `wait`, если задан), пишет одну страницу в `<outDir>/kb/`, расход `cost`. */
function roleEngine(
  seen: Seen,
  o: { cost?: number; ms?: number; write?: boolean; wait?: (job: EngineJob) => Promise<void> } = {},
): EngineAdapter {
  return {
    name: "role",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      seen.jobs.push(job);
      seen.live++;
      seen.max = Math.max(seen.max, seen.live);
      try {
        await new Promise((r) => setTimeout(r, o.ms ?? 20));
        if (o.wait) await o.wait(job);
        if (job.signal.aborted) {
          yield { type: "end", exit_code: null, error: "остановлен" };
          return;
        }
        if (o.write !== false) {
          const title = /Твой раздел — «([^»]+)»/.exec(job.prompt)![1]!;
          const file = path.join(job.outDir!, "kb", `${path.basename(job.outDir!)}.md`);
          fs.writeFileSync(file, `---\ntitle: ${title}\nkind: free\nsources: app/server/src, README.md\n---\n## Кратко\n${title}.\n`);
        }
        yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: o.cost ?? 0.1, model: "m" };
        yield { type: "end", exit_code: 0 };
      } finally {
        seen.live--;
      }
    },
  };
}

const req = (sections: KbFillSectionKey[], extra: object = {}) => KbFillRequestSchema.parse({ sections, ...extra });
const ALL: KbFillSectionKey[] = ["architecture", "data", "api", "web", "build", "decisions", "glossary"];

test("наполнение: не больше двух ролевых запусков одновременно, по разделу одно предложение с ролью и источниками", async (t) => {
  const seen: Seen = { jobs: [], live: 0, max: 0 };
  const s = await setup(t, { role: roleEngine(seen) });
  const p0 = await s.planner.startKbFill(s.pid, req(ALL));
  assert.equal(p0.kind, "kb_fill");
  assert.equal(p0.status, "running");
  assert.equal(p0.fill!.length, 7);
  assert.equal(p0.budget_usd, undefined);
  await s.planner.idle();

  assert.equal(seen.jobs.length, 7);
  assert.equal(seen.max, 2);
  // каждый запуск — своя роль и своя папка, только чтение репозитория
  assert.deepEqual(seen.jobs.map((j) => j.agent).sort(), ALL.map((k) => kbFillSection(k).role).sort());
  for (const j of seen.jobs) {
    assert.equal(j.cwd, s.repo);
    assert.deepEqual(j.allowedCommands, []);
    assert.ok(j.kbDir === undefined || j.kbDir.endsWith("knowledge"));
  }

  const plan = getPlan(s.db, p0.id)!;
  assert.equal(plan.status, "ready", plan.error);
  assert.equal(plan.error, "");
  assert.deepEqual(plan.file_errors, []);
  assert.match(plan.summary, /Архитектура \(architect\): готово, предложений 1/);
  assert.ok(plan.run_id !== null);

  const info = fillInfo(s.db, plan.id);
  assert.deepEqual(info.sections.map((x) => x.status), Array(7).fill("done"));
  for (const x of info.sections) assert.ok(x.run_id !== null && getRun(s.db, x.run_id)!.status === "ok");

  const props = listPlanProposals(s.db, plan.id);
  assert.equal(props.length, 7);
  const arch = props.find((p) => p.title === "Архитектура")!;
  assert.equal(arch.role, "architect");
  assert.deepEqual(arch.sources, ["app/server/src", "README.md"]);
  assert.equal(arch.file, "architecture/kb/architecture.md");
  assert.equal(props.find((p) => p.title === "Глоссарий")!.role, "writer");
  assert.equal(listPages(s.db, s.pid, { deleted: false }).length, 0);
});

test("«Принять всё»: страницы созданы с ролью и источниками, автор — роль; повтор — пусто", async (t) => {
  const seen: Seen = { jobs: [], live: 0, max: 0 };
  const s = await setup(t, { role: roleEngine(seen) });
  const p0 = await s.planner.startKbFill(s.pid, req(["architecture", "api", "glossary"]));
  await s.planner.idle();
  const res = acceptAllProposals(s.db, s.pid, p0.id);
  assert.equal(res.accepted.length, 3);
  assert.deepEqual(res.failed, []);
  const pages = listPages(s.db, s.pid, { deleted: false });
  assert.deepEqual(pages.map((p) => [p.title, p.role, p.updated_by]).sort(), [
    ["API", "backend", "backend"],
    ["Архитектура", "architect", "architect"],
    ["Глоссарий", "writer", "writer"],
  ]);
  assert.deepEqual(pages[0]!.sources, ["app/server/src", "README.md"]);
  assert.ok(listPlanProposals(s.db, p0.id).every((p) => p.status === "accepted"));
  assert.deepEqual(acceptAllProposals(s.db, s.pid, p0.id), { accepted: [], failed: [] });
});

// Потолок проверяется перед запуском раздела по фактическому расходу. Расход одного раздела здесь равен потолку:
// оба воркера стартуют при нулевом расходе, а после любого завершения видят потолок исчерпанным —
// результат не зависит от того, какой раздел и насколько раньше закончился (под нагрузкой CPU порядок любой).
test("потолок расхода: исчерпан после первых двух — оставшиеся не запускаются, план остановлен с причиной", async (t) => {
  const seen: Seen = { jobs: [], live: 0, max: 0 };
  const s = await setup(t, { role: roleEngine(seen, { cost: 1 }) });
  const p0 = await s.planner.startKbFill(s.pid, req(["architecture", "data", "api", "web"], { budget_usd: 1 }));
  assert.equal(p0.budget_usd, 1);
  await s.planner.idle();
  assert.deepEqual(seen.jobs.map(sectionKey).sort(), ["architecture", "data"]);
  const plan = getPlan(s.db, p0.id)!;
  assert.equal(plan.status, "stopped");
  assert.match(plan.error, /потолок расхода плана \$1\.00 исчерпан \(потрачено \$2\.00\) — не запущены разделы: «API», «Сайт и экраны»/);
  assert.deepEqual(fillInfo(s.db, plan.id).sections.map((x) => x.status), ["done", "done", "skipped", "skipped"]);
  // предложения сделанных разделов остаются и принимаются
  assert.equal(listPlanProposals(s.db, plan.id).length, 2);
});

test("потолок по умолчанию — default_budget_usd проекта; последний раздел, исчерпавший потолок, план не останавливает", async (t) => {
  const seen: Seen = { jobs: [], live: 0, max: 0 };
  // расход раздела равен потолку — исход не зависит от порядка завершения двух параллельных разделов
  const s = await setup(t, { role: roleEngine(seen, { cost: 0.5 }) }, { default_budget_usd: 0.5 });
  const p0 = await s.planner.startKbFill(s.pid, req(["architecture", "data", "api"]));
  assert.equal(p0.budget_usd, 0.5);
  await s.planner.idle();
  assert.deepEqual(seen.jobs.map(sectionKey).sort(), ["architecture", "data"]);
  const first = getPlan(s.db, p0.id)!;
  assert.equal(first.status, "stopped");
  assert.match(first.error, /потолок расхода плана \$0\.50 исчерпан \(потрачено \$1\.00\) — не запущены разделы: «API»/);

  const two = await s.planner.startKbFill(s.pid, req(["architecture", "data"]));
  await s.planner.idle();
  const plan = getPlan(s.db, two.id)!;
  assert.equal(plan.status, "ready", plan.error);
  assert.equal(plan.error, "");
});

test("потолок по фактическому расходу: первый раздел ниже потолка, второй ещё идёт — третий запускается, четвёртый нет", async (t) => {
  const seen: Seen = { jobs: [], live: 0, max: 0 };
  let planId = 0;
  const s = await setup(
    t,
    {
      role: roleEngine(seen, {
        cost: 0.3,
        // «Данные» держатся, пока «Архитектура» не учтена (раздел done) и не стартовал третий раздел
        async wait(job) {
          if (sectionKey(job) !== "data") return;
          await until(() => planId > 0 && fillInfo(s.db, planId).sections[0]?.status === "done", "«Архитектура» завершена");
          await until(() => seen.jobs.length >= 3, "третий раздел запущен");
        },
      }),
    },
    { default_budget_usd: 0.5 },
  );
  const p0 = await s.planner.startKbFill(s.pid, req(["architecture", "data", "api", "web"]));
  planId = p0.id;
  await s.planner.idle();
  // после «Архитектуры» потрачено 0.3 < 0.5 — её воркер берёт «API»; после «Данных» и «API» потолок исчерпан
  assert.deepEqual(seen.jobs.slice(0, 2).map(sectionKey).sort(), ["architecture", "data"]);
  assert.deepEqual(seen.jobs.slice(2).map(sectionKey), ["api"]);
  const plan = getPlan(s.db, p0.id)!;
  assert.equal(plan.status, "stopped");
  assert.match(plan.error, /потолок расхода плана \$0\.50 исчерпан \(потрачено \$0\.90\) — не запущены разделы: «Сайт и экраны»/);
  assert.deepEqual(fillInfo(s.db, plan.id).sections.map((x) => x.status), ["done", "done", "done", "skipped"]);
});

test("остановка: идущие разделы останавливаются, ждущие не запускаются, план stopped", async (t) => {
  const seen: Seen = { jobs: [], live: 0, max: 0 };
  const s = await setup(t, { role: roleEngine(seen, { ms: 200 }) });
  const p0 = await s.planner.startKbFill(s.pid, req(["architecture", "data", "api"]));
  // ждём старта двух разделов (а не фиксированную паузу): под нагрузкой CPU они стартуют позже
  const deadline = Date.now() + 10_000;
  while (seen.jobs.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(seen.jobs.length, 2, "два раздела должны стартовать до остановки");
  const stopped = await s.planner.stop(s.pid, p0.id);
  assert.equal(stopped.status, "stopped");
  assert.equal(seen.jobs.length, 2);
  assert.deepEqual(fillInfo(s.db, p0.id).sections.map((x) => x.status), ["stopped", "stopped", "stopped"]);
});

test("ни одной страницы — failed с причиной; три плана идут, четвёртый — conflict с номерами идущих", async (t) => {
  const seen: Seen = { jobs: [], live: 0, max: 0 };
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const s = await setup(t, { role: roleEngine(seen, { write: false, wait: () => gate }) });
  const p0 = await s.planner.startKbFill(s.pid, req(["api"]));
  const p1 = await s.planner.startKbFill(s.pid, req(["web"]));
  const p2 = await s.planner.startKbFill(s.pid, req(["data"]));
  assert.deepEqual([p0.status, p1.status, p2.status], ["running", "running", "running"]);
  await assert.rejects(
    s.planner.startKbFill(s.pid, req(["build"])),
    (e: unknown) =>
      e instanceof BoardError &&
      e.code === "conflict" &&
      e.message === `в проекте уже идут 3 плана (№${p0.id}, №${p1.id}, №${p2.id})`,
  );
  release();
  await s.planner.idle();
  const plan = getPlan(s.db, p0.id)!;
  assert.equal(plan.status, "failed");
  assert.match(plan.error, /«API» \(backend\): роль не предложила ни одной страницы/);
});

test("перезапуск сервиса: идущий план kb_fill — failed, запуски разделов закрыты, разделы stopped", async (t) => {
  const s = await setup(t, {});
  const plan = insertPlan(s.db, { project_id: s.pid, goal: "наполнить", kind: "kb_fill", engine: "claude", max_turns: 10, created: NOW });
  const run = insertRun(s.db, { project_id: s.pid, task_id: null, agent: "architect", role: "lead", engine: "claude", started: NOW });
  setPlanFill(s.db, plan.id, [
    { key: "architecture", role: "architect", status: "running", run_id: run.id, cost_usd: 0, proposals: 0, error: "" },
    { key: "api", role: "backend", status: "pending", run_id: null, cost_usd: 0, proposals: 0, error: "" },
    { key: "web", role: "frontend", status: "done", run_id: null, cost_usd: 0.1, proposals: 1, error: "" },
  ]);
  s.mk();
  assert.equal(getPlan(s.db, plan.id)!.status, "failed");
  assert.equal(getRun(s.db, run.id)!.status, "error");
  assert.deepEqual(fillInfo(s.db, plan.id).sections.map((x) => x.status), ["stopped", "stopped", "done"]);
});

test("оценка цены: история lead-запусков модели, иначе каталог, иначе нет цены", async (t) => {
  const s = await setup(t, { claude: roleEngine({ jobs: [], live: 0, max: 0 }) }, { default_budget_usd: 3 });
  const cat = s.planner.estimateKbFill(s.pid, { sections: 7, model: "claude-opus-5-5" });
  assert.equal(cat.source, "catalog");
  assert.equal(cat.model, "claude-opus-5-5");
  assert.equal(cat.sections, 7);
  assert.equal(cat.default_budget_usd, 3);
  const t0 = KB_FILL_TYPICAL_TOKENS;
  const per = (t0.input * 4 + t0.output * 20 + t0.cache_read * 0.2 + t0.cache_write * 5) / 1e6;
  assert.equal(cat.per_section_usd, Math.round(per * 10000) / 10000);
  assert.equal(cat.total_usd, Math.round(per * 7 * 10000) / 10000);

  for (const cost of [1, 2]) {
    const r = insertRun(s.db, { project_id: s.pid, task_id: null, agent: "lead", role: "lead", engine: "claude", model: "claude-opus-5-5", started: NOW });
    insertUsage(s.db, { run_id: r.id, status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: cost, model: "claude-opus-5-5", cost_source: "engine" });
  }
  const hist = s.planner.estimateKbFill(s.pid, { sections: 2, model: "claude-opus-5-5" });
  assert.equal(hist.source, "history");
  assert.equal(hist.per_section_usd, 1.5);
  assert.equal(hist.total_usd, 3);

  const none = estimateKbFill(s.db, { engine: "claude", model: null, sections: 1, default_budget_usd: null });
  assert.equal(none.source, "none");
  assert.equal(none.total_usd, null);
  assert.throws(() => s.planner.estimateKbFill(s.pid, { sections: 1, model: "нет-такой" }), /нет в каталоге/);
});

test("kbFillPrompt: раздел, роль, один файл в kb/, формат страницы, инструкция роли, только чтение", () => {
  const project = { name: "demo", path: "/repo", main_branch: "main" } as Parameters<typeof kbFillPrompt>[0]["project"];
  const text = kbFillPrompt({
    section: kbFillSection("data"),
    project,
    outDir: "/plans/5/data",
    kb: { dir: "/plans/5/knowledge", toc: "- [Что строим](page-1.md)" },
    instruction: "Пиши кратко.",
  });
  assert.ok(text.includes("«Данные: схема БД и миграции»"));
  assert.ok(text.includes("/plans/5/data/kb/data.md"));
  assert.ok(text.includes("role: architect"));
  assert.ok(text.includes("/plans/5/knowledge"));
  for (const h of ["## Кратко", "## Как устроено", "## Связи", "## Файлы", "## Изменения", "sources:", "[["]) {
    assert.ok(text.includes(h), h);
  }
  assert.match(text, /ТВОЯ ИНСТРУКЦИЯ:\nПиши кратко\./);
  assert.match(text, /только читаешь/);
  const empty = kbFillPrompt({ section: kbFillSection("glossary"), project, outDir: "/o", kb: null, instruction: "" });
  assert.match(empty, /Страниц в базе знаний пока нет/);
  assert.ok(!empty.includes("ТВОЯ ИНСТРУКЦИЯ"));
});

test("fillInfo: у старого плана без полей — без потолка и без разделов; битый JSON — пусто", async (t) => {
  const s = await setup(t, {});
  const plan = insertPlan(s.db, { project_id: s.pid, goal: "старый", engine: "claude", max_turns: 10, created: NOW });
  assert.deepEqual(fillInfo(s.db, plan.id), { budget_usd: null, sections: [] });
  s.db.prepare("INSERT INTO plan_kb_fill (plan_id, budget_usd, fill) VALUES (?, 2, 'не json')").run(plan.id);
  assert.equal(fillInfo(s.db, plan.id).budget_usd, 2);
  assert.deepEqual(fillInfo(s.db, plan.id).sections, []);
});

test("сбой initPlanFill после insertPlan: план failed с причиной, роли не запущены, новый план не заблокирован", async (t) => {
  const seen: Seen = { jobs: [], live: 0, max: 0 };
  const s = await setup(t, { role: roleEngine(seen) });
  // Заглушка сбоя initPlanFill: триггер отклоняет запись разделов плана.
  s.db.exec("CREATE TRIGGER stub_fill BEFORE INSERT ON plan_kb_fill BEGIN SELECT RAISE(ABORT, 'заглушка: fill'); END");
  await assert.rejects(s.planner.startKbFill(s.pid, req(["api"])), /заглушка: fill/);
  const failed = listPlansByStatus(s.db, ["failed"], s.pid);
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.kind, "kb_fill");
  assert.equal(failed[0]!.error, "не удалось подготовить план: заглушка: fill");
  assert.equal(runningPlan(s.db, s.pid), undefined);
  await s.planner.idle();
  assert.equal(seen.jobs.length, 0);

  s.db.exec("DROP TRIGGER stub_fill");
  const next = await s.planner.startKbFill(s.pid, req(["api"]));
  await s.planner.idle();
  assert.equal(getPlan(s.db, next.id)!.status, "ready");
});
