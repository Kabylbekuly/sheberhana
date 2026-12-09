import "./helpers/check-sandbox.ts";
import type { JevClient } from "../src/routing/jev.ts";
import { fileDiff } from "../src/core/lenses.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema, ProjectSchema, TaskDetailSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { DatabaseSync } from "node:sqlite";
import { migrate, openDb } from "../src/db/index.ts";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { getProject, insertProject, updateProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, listEvents, updateTask } from "../src/db/tasks.ts";
import { listRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import type { DoneGuards } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import {
  anchored,
  createLensRunner,
  diffAnchors,
  lensPrompt,
  lensesFor,
  parseFindings,
} from "../src/core/lenses.ts";
import { claudeArgs } from "../src/engines/claude.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { gitOk } from "../src/git/exec.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

const START = "2000-01-01 00:00:00";
const GUARDS: DoneGuards = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };
const USAGE: Extract<EngineEvent, { type: "usage" }> = {
  type: "usage",
  status: "ok",
  turns: 2,
  input: 10,
  output: 5,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0.01,
  model: "fake-cheap",
};

/** Ответ линзы: JSON-массив находок; lens — ключ линзы, round — какой раз эту линзу зовут. */
type Answer = (lens: string, round: number) => unknown[] | string;

/**
 * Поддельный движок: исполнитель — как fake (пишет shared.txt, коммитит, done); линза (readOnly) —
 * записывает задание и отвечает находками из answer.
 */
function lensEngine(answer: Answer) {
  const base = createFakeAdapter({ delayMs: 5 });
  const jobs: EngineJob[] = [];
  const rounds = new Map<string, number>();
  const adapter: EngineAdapter = {
    name: "fake",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      if (!job.readOnly) {
        yield* base.run(job);
        return;
      }
      jobs.push(job);
      const lens = job.agent.replace(/^lens-/, "");
      const n = (rounds.get(lens) ?? 0) + 1;
      rounds.set(lens, n);
      // команды доски линзе недоступны
      const tried = await job.session.reject("попытка вернуть");
      assert.equal(tried.ok, false);
      const a = answer(lens, n);
      yield { type: "text", text: "смотрю git diff" };
      yield { type: "text", text: typeof a === "string" ? a : `Итог:\n\`\`\`json\n${JSON.stringify(a)}\n\`\`\`` };
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
  return { adapter, jobs };
}

async function setup(t: { after: (fn: () => void) => void }, answer: Answer, project: Record<string, unknown> = {}, jev?: JevClient) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-lenses-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  await gitOk(repo, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);

  const db = openDb(":memory:");
  const p = insertProject(
    db,
    CreateProjectSchema.parse({ name: "demo", path: repo, check: "! grep -q bad shared.txt", ...project }),
    "2026-11-25 10:00",
  );
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const eng = lensEngine(answer);
  const engines = { fake: eng.adapter };
  const lenses = createLensRunner({ db, board, bus, engines, jev });
  const pid = p.id;
  // линзы с 09.12.2026 — только security и только у задачи с галочкой «Безопасность» (здесь — у «сложной»);
  // «Тесты» — чтобы закрытие проверяло «Итог» и check, как раньше
  const mk = (id: string, complexity: "easy" | "normal" | "hard" = "hard") =>
    board.create(
      pid,
      CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`], complexity, strict_tests: true, strict_security: complexity === "hard", verify_agent: false }),
    );
  const done: { id: string; status: string; pending: boolean }[] = [];
  const opts = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
    db,
    board,
    bus,
    projectId: pid,
    name: "w1",
    engine: "fake",
    engines,
    review: false,
    budget: {},
    runStart: START,
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    onDone: async (id) => {
      const t = getTask(db, pid, id)!;
      done.push({ id, status: t.status, pending: t.lenses_pending === true });
    },
    log: () => {},
    lenses,
    ...extra,
  });
  const events = (id: string) => listEvents(db, pid, id);
  const lensRuns = () => listRuns(db, { projectId: pid }).filter((r) => r.agent.startsWith("lens-"));
  return { db, pid, repo, board, bus, lenses, engines, jobs: eng.jobs, mk, done, opts, events, lensRuns };
}

test("задача с «Безопасностью»: линза security, major — один возврат с замечанием к строке; во втором раунде чисто — задача идёт дальше", async (t) => {
  const ID = "SPR-1-A-HARD";
  const s = await setup(t, (lens, round) =>
    lens === "security" && round === 1
      ? [
          { path: "shared.txt", line: 1, severity: "major", text: "в файл пишется ID задачи без проверки" },
          { path: "shared.txt", line: 1, severity: "minor", text: "мелочь" },
          { path: "other.txt", line: 5, severity: "critical", text: "строки нет в диффе" },
        ]
      : [],
  );
  s.mk(ID);
  const r = await runWorker(s.opts());
  assert.equal(r.reason, "задач больше нет, выхожу");

  // первый раунд — линза security, второй — снова она
  const runs = s.lensRuns();
  assert.equal(runs.length, 2);
  assert.deepEqual([...new Set(runs.map((x) => x.agent))].sort(), ["lens-security"]);
  assert.ok(runs.every((x) => x.role === "reviewer" && x.engine === "fake" && x.status === "ok"));

  const ev = s.events(ID);
  const back = ev.filter((e) => e.kind === "reject");
  assert.equal(back.length, 1, "одним возвратом");
  assert.equal(back[0]!.who, "lenses");
  assert.match(back[0]!.text, /^ВОЗВРАЩЕНА С ПРОВЕРКИ: линзы нашли замечания строже minor \(1, ещё мелких 1\)/);
  assert.ok(back[0]!.text.includes("- shared.txt:1 — [security, major] в файл пишется ID задачи без проверки"));
  assert.ok(!back[0]!.text.includes("other.txt"), "находка без строки диффа отброшена");
  assert.ok(ev.some((e) => e.text === "линза security: отброшено находок без привязки к строке диффа — 1"));
  assert.ok(ev.some((e) => e.text === "линзы: замечаний нет — задача идёт дальше"));

  const task = getTaskDetail(s.db, s.pid, ID)!;
  assert.equal(task.status, "done");
  assert.equal(task.returns, 1);
  assert.equal(task.lenses_pending, undefined);
  // замечания — в описании, как у возврата владельцем: исполнитель видит их в файле задачи
  assert.ok(task.body.includes("## Замечания линз — возврат 1"));
  assert.ok(task.body.includes("- shared.txt:1 — [security, major] в файл пишется ID задачи без проверки"));
  // после второго раунда находок нет, но поле есть: линзы смотрели
  assert.deepEqual(task.findings, []);
  // слияние (onDone) — только после линз и только один раз
  assert.deepEqual(s.done, [{ id: ID, status: "done", pending: false }]);
});

test("только minor — запись в журнал, задача сразу идёт дальше; находки отдаются в задаче", async (t) => {
  const ID = "SPR-1-A-MINOR";
  const s = await setup(t, (lens) => (lens === "security" ? [{ path: "shared.txt", line: 1, severity: "minor", text: "нет теста" }] : []));
  s.mk(ID);
  await runWorker(s.opts());
  assert.equal(s.lensRuns().length, 1);
  const task = TaskDetailSchema.parse(getTaskDetail(s.db, s.pid, ID));
  assert.equal(task.status, "done");
  assert.equal(task.returns, 0);
  assert.deepEqual(task.findings, [{ lens: "security", path: "shared.txt", line: 1, severity: "minor", text: "нет теста" }]);
  const ev = s.events(ID);
  assert.ok(!ev.some((e) => e.kind === "reject"));
  assert.ok(ev.some((e) => e.text === "линзы: только мелкие замечания (1) — задача идёт дальше\n- shared.txt:1 — [security, minor] нет теста"));
  assert.ok(ev.some((e) => e.who === "lens-security" && e.kind === "usage" && e.text.startsWith("расход линзы security: fake fake-cheap")), "расход линзы в журнале");
  assert.deepEqual(s.done, [{ id: ID, status: "done", pending: false }]);
});

test("с проверкой: пока идут линзы, задача в review с флагом — проверяющий её не берёт; после линз — берёт", async (t) => {
  const ID = "SPR-1-A-REV";
  const s = await setup(t, () => []);
  s.mk(ID);
  const orig = s.lenses.run;
  let checked = false;
  s.lenses.run = async (pid, id, o) => {
    checked = true;
    const t0 = getTask(s.db, pid, id)!;
    assert.equal(t0.status, "review");
    assert.equal(t0.lenses_pending, true);
    assert.equal(s.board.reviewTake(pid, "w2"), null, "pickReview пропускает задачу с идущими линзами");
    assert.throws(() => s.board.reviewTake(pid, "w2", { id }), (e: unknown) => e instanceof BoardError && e.code === "conflict");
    assert.throws(() => s.board.approve(pid, id, "w2"), BoardError);
    return orig(pid, id, o);
  };
  await runWorker(s.opts({ review: true, only: (x) => x.id === ID }));
  assert.equal(checked, true);
  assert.equal(s.lensRuns().length, 1);
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.status, "review");
  assert.equal(task.lenses_pending, undefined);
  assert.equal(s.board.reviewTake(s.pid, "w2")?.id, ID);
});

test("лёгкая задача и пустой review_lenses — линзы не запускаются", async (t) => {
  const s = await setup(t, () => [{ path: "shared.txt", line: 1, severity: "critical", text: "не должно случиться" }]);
  s.mk("SPR-1-A-EASY", "easy");
  s.mk("SPR-1-A-NORMAL", "normal");
  await runWorker(s.opts());
  assert.equal(s.lensRuns().length, 0);
  assert.equal(s.jobs.length, 0);
  for (const id of ["SPR-1-A-EASY", "SPR-1-A-NORMAL"]) {
    const d = getTaskDetail(s.db, s.pid, id)!;
    assert.equal(d.status, "done");
    assert.equal(d.findings, undefined);
    assert.ok(!d.events.some((e) => e.text.startsWith("идут линзы")));
  }

  const off = await setup(t, () => [{ path: "shared.txt", line: 1, severity: "critical", text: "не должно случиться" }], {
    review_lenses: [],
  });
  assert.deepEqual(getProject(off.db, off.pid)!.review_lenses, []);
  off.mk("SPR-1-A-HARD");
  await runWorker(off.opts());
  assert.equal(off.lensRuns().length, 0);
  assert.equal(getTask(off.db, off.pid, "SPR-1-A-HARD")!.status, "done");
});

test("линзы не могут менять файлы: задание только на чтение, аргументы claude без правок", async (t) => {
  const s = await setup(t, () => []);
  s.mk("SPR-1-A-RO");
  await runWorker(s.opts());
  assert.equal(s.jobs.length, 1);
  for (const job of s.jobs) {
    assert.equal(job.readOnly, true);
    assert.equal(job.role, "reviewer");
    assert.deepEqual(job.allowedCommands, []);
    const args = claudeArgs(job);
    const at = (flag: string) => args.indexOf(flag);
    assert.equal(args[at("--permission-mode") + 1], "plan");
    const tools = args.slice(at("--tools") + 1, at("--allowedTools"));
    assert.deepEqual(tools, ["Read", "Glob", "Grep", "Bash"]);
    const allowed = args.slice(at("--allowedTools") + 1, at("--disallowedTools"));
    assert.deepEqual(allowed, ["Read", "Glob", "Grep", "Bash(git diff:*)", "Bash(git show:*)", "Bash(git log:*)"]);
    assert.ok(!allowed.some((a) => /Edit|Write|sheber/.test(a)), "ни правок, ни доски");
    assert.deepEqual(args.slice(at("--disallowedTools") + 1), ["Edit", "Write", "NotebookEdit"]);
    assert.ok(!args.includes("--add-dir"));
  }
  // проверяющий без readOnly — прежние аргументы
  const reviewer = claudeArgs({ ...s.jobs[0]!, readOnly: false });
  assert.equal(reviewer[reviewer.indexOf("--permission-mode") + 1], "default");
});

test("барьер доски: done с линзами ставит флаг, очередь слияния ждёт; done через API — как раньше", async (t) => {
  const s = await setup(t, () => []);
  const guards = GUARDS;
  s.mk("SPR-1-A-BAR");
  s.board.take(s.pid, "SPR-1-A-BAR", "w1");
  const r = await s.board.done(s.pid, "SPR-1-A-BAR", { force: true, review: false, guards, lenses: true });
  assert.equal(r.task.status, "done");
  assert.equal(r.task.lenses_pending, true);
  assert.ok(s.events("SPR-1-A-BAR").some((e) => e.text === "идут линзы: security — слияние ждёт их итога"));
  const keepAwake = { during: <T>(f: () => Promise<T>) => f(), hold: () => () => {}, holds: () => 0, active: () => false, shutdown: () => {} };
  const mq = createMergeQueue({ db: s.db, board: s.board, keepAwake });
  const one = await mq.mergeOne(s.pid, "SPR-1-A-BAR");
  assert.equal(one.result, "skipped");
  assert.match(one.message, /идут линзы/);
  assert.deepEqual(await mq.mergeAll(s.pid), []);

  // без lenses (ручной sheber done через API) — флага нет
  s.mk("SPR-1-A-API");
  s.board.take(s.pid, "SPR-1-A-API", "w1");
  const api = await s.board.done(s.pid, "SPR-1-A-API", { force: true, review: false, guards });
  assert.equal(api.task.lenses_pending, undefined);
});

test("перезапуск посреди линз: сирота с флагом подхватывается, повторный вызов не запускает вторые линзы", async (t) => {
  const s = await setup(t, () => [{ path: "shared.txt", line: 1, severity: "major", text: "сломано" }]);
  const ID = "SPR-1-A-ORPHAN";
  s.mk(ID);
  // исполнитель «упал» после done: ветка с изменением есть, флаг стоит
  await gitOk(s.repo, ["checkout", "-q", "-b", `task/${ID}`]);
  fs.writeFileSync(path.join(s.repo, "shared.txt"), "changed\n");
  await gitOk(s.repo, ["commit", "-q", "-am", "change"]);
  await gitOk(s.repo, ["checkout", "-q", "main"]);
  s.board.take(s.pid, ID, "w1");
  await s.board.done(s.pid, ID, {
    force: true,
    review: false,
    guards: GUARDS,
    lenses: true,
  });

  // «новый процесс»: свой раннер линз
  const fresh = createLensRunner({ db: s.db, board: s.board, bus: s.bus, engines: s.engines });
  const after: string[] = [];
  const ac = new AbortController();
  const started = fresh.resume({ engine: "fake", signal: ac.signal, after: (_p, id) => after.push(id) });
  assert.deepEqual(started, [ID]);
  assert.deepEqual(fresh.resume({ engine: "fake", signal: ac.signal }), [], "уже идут — второй раз не запускаются");
  const wait = await fresh.run(s.pid, ID, { engine: "fake", signal: ac.signal });
  assert.equal(wait.stopped, false);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(after, [ID]);
  assert.equal(s.lensRuns().length, 1);
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.status, "new");
  assert.equal(task.lenses_pending, undefined);
  assert.deepEqual(fresh.resume({ engine: "fake", signal: ac.signal }), [], "после итога сирот нет");
});

test("остановка посреди линз: флаг остаётся, задача не уходит дальше", async (t) => {
  const s = await setup(t, () => []);
  const ID = "SPR-1-A-STOP";
  s.mk(ID);
  s.board.take(s.pid, ID, "w1");
  await s.board.done(s.pid, ID, {
    force: true,
    review: false,
    guards: GUARDS,
    lenses: true,
  });
  await gitOk(s.repo, ["branch", `task/${ID}`]);
  const ac = new AbortController();
  ac.abort();
  const r = await s.lenses.run(s.pid, ID, { engine: "fake", signal: ac.signal });
  assert.equal(r.stopped, true);
  assert.equal(getTask(s.db, s.pid, ID)!.lenses_pending, true);
});

test("линза не ответила массивом — заметка, задача идёт дальше", async (t) => {
  const s = await setup(t, (lens) => (lens === "security" ? "не смогла разобраться" : []));
  s.mk("SPR-1-A-NOANS");
  await runWorker(s.opts());
  const ev = s.events("SPR-1-A-NOANS");
  assert.ok(ev.some((e) => e.text === "линза security не дала результата: ответ не JSON-массив находок"));
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-NOANS")!.status, "done");
});

test("модель линзы — по правилу сложности easy", async (t) => {
  const s = await setup(t, () => []);
  const { setProjectRouting } = await import("../src/db/routing.ts");
  const { EMPTY_PROJECT_ROUTING } = await import("@sheberhana/shared");
  setProjectRouting(s.db, s.pid, { ...EMPTY_PROJECT_ROUTING, rules: { easy: { engine: "fake", model: "fake-mini" }, normal: null, hard: null } });
  s.mk("SPR-1-A-MODEL");
  await runWorker(s.opts());
  assert.ok(s.jobs.length === 1 && s.jobs.every((j) => j.model === "fake-mini"));
  assert.ok(s.lensRuns().every((r) => r.model === "fake-mini" && r.model_source === "project_rule"));
});

// ---------- чистые функции ----------

test("lensesFor: только security и только с галочкой «Безопасность»; проект может выключить", () => {
  assert.deepEqual(lensesFor({}, { complexity: "hard" }), []);
  assert.deepEqual(lensesFor({}, {}), []);
  assert.deepEqual(lensesFor({}, { complexity: "easy", strict_security: true }), ["security"]);
  assert.deepEqual(lensesFor({ review_lenses: [] }, { complexity: "hard", strict_security: true }), []);
  assert.deepEqual(lensesFor({ review_lenses: ["tests"], review_lenses_from: "normal" }, { strict_security: true }), []);
});

test("parseFindings: последний JSON-массив, битые записи пропускаются", () => {
  assert.equal(parseFindings("security", ["нет ответа"]), null);
  assert.deepEqual(parseFindings("errors", ["[]"]), []);
  const r = parseFindings("errors", [
    '[{"path":"x","line":1,"severity":"major","text":"старый"}]',
    'Вот:\n```json\n[{"path":"b/src/a.ts","line":"3","severity":"MAJOR","text":"null не проверен"},{"path":"a","line":0,"severity":"major","text":"x"},{"path":"a","line":2,"severity":"blocker","text":"x"}]\n```',
  ]);
  assert.deepEqual(r, [{ lens: "errors", path: "src/a.ts", line: 3, severity: "major", text: "null не проверен" }]);
});

test("diffAnchors: строки новой версии из заголовков кусков; удалённые файлы не считаются", () => {
  const patch = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -10,2 +10,4 @@ fn",
    " x",
    "+y",
    "@@ -40 +42 @@",
    "-z",
    "+w",
    "diff --git a/gone.ts b/gone.ts",
    "--- a/gone.ts",
    "+++ /dev/null",
    "@@ -1,3 +0,0 @@",
  ].join("\n");
  const a = diffAnchors(patch);
  assert.deepEqual(a.get("src/a.ts"), [[10, 13], [42, 42]]);
  assert.equal(a.has("gone.ts"), false);
  assert.equal(anchored({ path: "src/a.ts", line: 13 }, a), true);
  assert.equal(anchored({ path: "src/a.ts", line: 14 }, a), false);
  assert.equal(anchored({ path: "src/a.ts", line: 42 }, a), true);
  assert.equal(anchored({ path: "gone.ts", line: 1 }, a), false);
});

test("lensPrompt: формат находок и запрет писать без строки диффа", () => {
  const p = lensPrompt({ lens: "security", taskId: "SPR-1-A-X", taskFile: "/t/x.md", cwd: "/w", mainBranch: "main" });
  assert.ok(p.includes("git diff main...task/SPR-1-A-X"));
  assert.ok(p.includes('"path"') && p.includes('"line"') && p.includes('"severity"') && p.includes('"text"'));
  assert.ok(p.includes("не привязано к строке диффа"));
  assert.ok(p.includes("секреты"));
});

// ---------- схема и проект ----------

test("миграция review_lenses: старые проекты получают линзы по умолчанию, старые задачи — без флага и находок", () => {
  const v = MIGRATIONS.findIndex((m) => m.name === "review_lenses") + 1;
  assert.ok(v > 1);
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, v - 1));
  db.prepare("INSERT INTO projects (name, path, check_cmd, created) VALUES (?, ?, ?, ?)").run("old", "/old", "", "2026-11-27 10:00");
  const board = createBoard({ db, bus: new EventBus() });
  board.create(1, CreateTaskSchema.parse({ id: "SPR-1-A-OLD", title: "old", complexity: "hard" }));
  assert.deepEqual(migrate(db), { from: v - 1, to: MIGRATIONS.length });
  const p = getProject(db, 1)!;
  assert.deepEqual(p.review_lenses, ["security", "errors", "tests"]);
  assert.equal(p.review_lenses_from, "hard");
  const d = getTaskDetail(db, 1, "SPR-1-A-OLD")!;
  assert.equal(d.lenses_pending, undefined);
  assert.equal(d.findings, undefined);
  db.close();
});

test("проект: review_lenses и порог меняются, пустой список выключает, повторы — ошибка схемы", () => {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/p", review_lenses: ["tests"], review_lenses_from: "normal" }), "2026-01-01 00:00");
  assert.deepEqual(p.review_lenses, ["tests"]);
  assert.equal(p.review_lenses_from, "normal");
  const q = updateProject(db, p.id, { review_lenses: [] })!;
  assert.deepEqual(q.review_lenses, []);
  assert.equal(ProjectSchema.shape.review_lenses.safeParse(["tests", "tests"]).success, false);
  // испорченная строка в базе — по умолчанию
  db.prepare("UPDATE projects SET review_lenses = 'oops' WHERE id = ?").run(p.id);
  assert.deepEqual(getProject(db, p.id)!.review_lenses, ["security", "errors", "tests"]);
  db.close();
});

test("находки в задаче: старые записи без находок — поля нет; битая строка не роняет чтение", async (t) => {
  const s = await setup(t, () => []);
  s.mk("SPR-1-A-OLD");
  assert.equal(getTaskDetail(s.db, s.pid, "SPR-1-A-OLD")!.findings, undefined);
  updateTask(s.db, s.pid, "SPR-1-A-OLD", { lens_findings: [{ lens: "tests", path: "a", line: 1, severity: "minor", text: "x" }] });
  assert.equal(getTaskDetail(s.db, s.pid, "SPR-1-A-OLD")!.findings!.length, 1);
  s.db.prepare("UPDATE tasks SET lens_findings = '{bad' WHERE id = ?").run("SPR-1-A-OLD");
  assert.equal(getTaskDetail(s.db, s.pid, "SPR-1-A-OLD")!.findings, undefined);
});

/** Поддельный Jev для линз: на каждый вопрос f<i> — одна и та же вероятность «да, это дефект». */
function lensJev(noul: number) {
  const asked: { state: unknown; questions: string[] }[] = [];
  const client: JevClient = {
    async ask(state, questions) {
      asked.push({ state, questions: Object.keys(questions) });
      return Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul" as const, noul }]));
    },
  };
  return { client, asked };
}

const MAJOR = [{ path: "shared.txt", line: 1, severity: "major", text: "ложная тревога" }];

test("Jev: уверенно «не дефект» — major понижен до minor, задача идёт дальше без возврата", async (t) => {
  const ID = "SPR-1-A-JEVLOW";
  const jev = lensJev(0.05);
  const s = await setup(t, (lens, round) => (lens === "security" && round === 1 ? MAJOR : []), {}, jev.client);
  s.mk(ID);
  await runWorker(s.opts());
  const task = getTaskDetail(s.db, s.pid, ID)!;
  assert.equal(task.status, "done");
  assert.equal(task.returns, 0);
  assert.deepEqual(task.findings, [{ lens: "security", path: "shared.txt", line: 1, severity: "minor", text: "ложная тревога" }]);
  const ev = s.events(ID);
  assert.ok(!ev.some((e) => e.kind === "reject"));
  assert.ok(ev.some((e) => e.text === "Jev понизил до minor (security, shared.txt:1, было major): не похоже на дефект этого изменения, уверенность 95%"));
  assert.equal(jev.asked.length, 1);
  assert.deepEqual(jev.asked[0]!.questions, ["f0"]);
  const f0 = (jev.asked[0]!.state as { findings: Record<string, { file_diff: string }> }).findings.f0!;
  assert.match(f0.file_diff, /^diff --git a\/shared.txt b\/shared.txt/);
});

test("Jev: дефект или не уверен — возврат как раньше; без блокирующих находок Jev не спрашивают", async (t) => {
  for (const noul of [0.9, 0.5]) {
    const ID = `SPR-1-A-JEV${Math.round(noul * 10)}`;
    const jev = lensJev(noul);
    const s = await setup(t, (lens, round) => (lens === "security" && round === 1 ? MAJOR : []), {}, jev.client);
    s.mk(ID);
    await runWorker(s.opts());
    assert.equal(s.events(ID).filter((e) => e.kind === "reject").length, 1);
    assert.equal(jev.asked.length, 1, "второй раунд чистый — Jev не спрашивают");
  }
});

test("fileDiff: кусок диффа одного файла", () => {
  const patch = "diff --git a/x.ts b/x.ts\n+1\ndiff --git a/y.ts b/y.ts\n+2\n";
  assert.equal(fileDiff(patch, "y.ts"), "diff --git a/y.ts b/y.ts\n+2\n");
  assert.equal(fileDiff(patch, "z.ts"), "");
});
