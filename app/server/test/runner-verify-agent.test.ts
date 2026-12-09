import "./helpers/check-sandbox.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema, TaskSchema } from "@sheberhana/shared";
import type { EngineEvent, Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, listEvents, updateTask } from "../src/db/tasks.ts";
import { listRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { UNVERIFIED, VERIFY_NOTES_HEADING, VERIFY_TAKE, needsVerifier, verifyRoundDone } from "../src/core/verify-agent.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { pickVerifier } from "../src/runner/pick-agent.ts";
import type { PickCandidate } from "../src/runner/pick-agent.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

// Галочка «Проверка другим агентом» (verify_agent): один круг проверки агентом на другом движке или модели.
//
// Поле verify_agent в схеме задачи добавляет соседняя ветка. До слияния флаг ставится подменой TaskSchema.parse:
// задачи из FLAGGED получают verify_agent: true. После слияния — создавать задачу с verify_agent: true и убрать подмену.
const FLAGGED = new Set<string>();
const schema = TaskSchema as unknown as { parse: (v: unknown) => Task };
const parse = schema.parse.bind(TaskSchema);
schema.parse = (v: unknown) => {
  const t = parse(v);
  return FLAGGED.has(t.id) ? ({ ...t, verify_agent: true } as Task) : t;
};
after(() => {
  schema.parse = parse;
});

const START = "2000-01-01 00:00:00";

/** Движок проверяющего, который падает, не ответив. */
const crashing: EngineAdapter = {
  name: "fake2",
  async *run(): AsyncIterable<EngineEvent> {
    yield { type: "end", exit_code: 3, error: "движок упал" };
  },
};

async function setup(t: { after: (fn: () => void) => void }, o: { reviewer?: EngineAdapter | null; sameEngine?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-verify-")));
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
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-12-09 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pid = p.id;
  const engines: Record<string, EngineAdapter> = { fake: createFakeAdapter({ delayMs: 10 }) };
  if (o.reviewer !== null) {
    const engine = o.sameEngine ? "fake" : "fake2";
    if (!o.sameEngine) engines.fake2 = o.reviewer ?? createFakeAdapter({ delayMs: 10 });
    insertAgent(db, { name: "rev1", role: "reviewer", engine, allowed_commands: [] });
  }
  // файл задачи на каждом запуске исполнителя: видит ли он замечания проверяющего
  const taskFiles: string[] = [];
  const fake = engines.fake!;
  engines.fake = {
    ...fake,
    run(job: EngineJob) {
      if (job.role === "worker" && job.taskFile) taskFiles.push(fs.readFileSync(job.taskFile, "utf8"));
      return fake.run(job);
    },
  };
  const mk = (id: string, flagged = true) => {
    if (flagged) FLAGGED.add(id);
    return board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  };
  const lines: string[] = [];
  const done: string[] = [];
  const opts = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
    db, board, bus, projectId: pid, name: "w1", engine: "fake", engines, review: false, budget: {}, runStart: START,
    pollMs: 20, signal: new AbortController().signal, peers: () => [], setIdle: () => {},
    onDone: async (id) => void done.push(id),
    log: (l) => lines.push(l),
    ...extra,
  });
  const texts = (id: string) => listEvents(db, pid, id).map((e) => `${e.who} · ${e.text}`);
  const roles = (id: string) => listRuns(db, { projectId: pid }).filter((r) => r.task_id === id).map((r) => `${r.role}:${r.engine}`);
  return { db, pid, board, mk, lines, done, opts, texts, roles, taskFiles, repo };
}

test("needsVerifier: только verify_agent === true", () => {
  const base = { id: "X" } as Task;
  assert.equal(needsVerifier(base), false);
  assert.equal(needsVerifier({ ...base, verify_agent: false } as Task), false);
  assert.equal(needsVerifier({ ...base, verify_agent: true } as Task), true);
});

test("verifyRoundDone: круг — решение или «не проверена» после взятия; прерванная проверка кругом не считается", () => {
  const take = { kind: "to_review" as const, text: `${VERIFY_TAKE}: rev1` };
  assert.equal(verifyRoundDone([]), false);
  assert.equal(verifyRoundDone([take]), false);
  assert.equal(verifyRoundDone([{ kind: "reject", text: "ВОЗВРАЩЕНА" }, take]), false, "возврат до проверки — не её круг");
  assert.equal(verifyRoundDone([take, { kind: "reject", text: "ВОЗВРАЩЕНА С ПРОВЕРКИ: x" }]), true);
  assert.equal(verifyRoundDone([take, { kind: "approve", text: "ОДОБРЕНО" }]), true);
  assert.equal(verifyRoundDone([take, { kind: "note", text: `${UNVERIFIED}: упал` }]), true);
});

test("pickVerifier: другой движок или другая модель, проверяющий, без лимита", () => {
  const c = (id: number, engine: string, model?: string, extra: Partial<PickCandidate> = {}, role: "reviewer" | "worker" = "reviewer"): PickCandidate => ({
    agent: { id, name: `a${id}`, role, engine, ...(model ? { model } : {}), allowed_commands: [] },
    installed: true,
    ...extra,
  });
  const exec = { engine: "claude", model: "opus" };
  assert.equal(pickVerifier([c(1, "claude", "opus")], exec).agent, null, "тот же движок и модель — нельзя");
  assert.equal(pickVerifier([c(1, "codex", undefined, {}, "worker")], exec).agent, null, "исполнитель — не проверяющий");
  assert.equal(pickVerifier([c(2, "claude", "sonnet")], exec).agent?.agent.id, 2, "та же модель другого движка — можно");
  assert.equal(pickVerifier([c(3, "codex")], exec).agent?.agent.id, 3);
  assert.equal(pickVerifier([c(3, "codex", undefined, { limit_until: "2099-01-01 00:00:00" })], exec).agent, null);
  assert.equal(pickVerifier([c(3, "codex", undefined, { installed: false })], exec).agent, null);
  const devlead = c(9, "codex", undefined, { role_key: "devlead" });
  assert.equal(pickVerifier([c(4, "codex"), devlead], exec).agent?.agent.id, 9, "роль devlead — первой");
});

test("approve: один круг проверки другим агентом, потом слияние", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const r = await runWorker(s.opts());
  assert.equal(r.reason, "задач больше нет, выхожу");
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(task.status, "done");
  assert.equal(task.reviewer, "w1-verify");
  assert.deepEqual(s.roles("SPR-1-A-ONE"), ["worker:fake", "reviewer:fake2"]);
  assert.deepEqual(s.done, ["SPR-1-A-ONE"]);
  const ev = s.texts("SPR-1-A-ONE");
  assert.ok(ev.some((x) => x.startsWith(`sheber · ${VERIFY_TAKE}: `) && x.includes("(rev1)")), ev.join("\n"));
  assert.ok(ev.includes("w1-verify · ОДОБРЕНО: годится"));
});

test("reject: один возврат с замечаниями, после исправления — слияние без второго круга и без паузы", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-REJECT");
  // прошлый возврат (например, с PR) не ставит задачу с галочкой на паузу: предела возвратов нет
  updateTask(s.db, s.pid, "SPR-1-A-REJECT", { returns: 5 });
  const r = await runWorker(s.opts());
  assert.equal(r.reason, "задач больше нет, выхожу");
  const task = getTask(s.db, s.pid, "SPR-1-A-REJECT")!;
  assert.equal(task.status, "done");
  assert.equal(task.returns, 6);
  assert.deepEqual(s.roles("SPR-1-A-REJECT"), ["worker:fake", "reviewer:fake2", "worker:fake"], "второго круга нет");
  assert.deepEqual(s.done, ["SPR-1-A-REJECT"]);
  // при возврате исполнитель видит замечания в файле задачи
  assert.equal(s.taskFiles.length, 2);
  assert.ok(!s.taskFiles[0]!.includes("поправь"));
  assert.ok(s.taskFiles[1]!.includes(VERIFY_NOTES_HEADING) && s.taskFiles[1]!.includes("поправь"));
  // замечания остаются в задаче для владельца
  assert.ok(getTaskDetail(s.db, s.pid, "SPR-1-A-REJECT")!.body.includes(`${VERIFY_NOTES_HEADING} (w1-verify)\n\nпоправь`));
  const ev = s.texts("SPR-1-A-REJECT");
  assert.ok(ev.includes("w1-verify · ВОЗВРАЩЕНА С ПРОВЕРКИ: поправь"));
  assert.ok(ev.some((x) => x.includes("круг уже пройден, второго круга нет")), ev.join("\n"));
  assert.ok(!ev.some((x) => x.includes("HOLD")), "пауз нет");
});

test("проверяющий упал — слияние с отметкой «не проверена», не пауза", async (t) => {
  const s = await setup(t, { reviewer: crashing });
  s.mk("SPR-1-A-ONE");
  const r = await runWorker(s.opts());
  assert.equal(r.reason, "задач больше нет, выхожу");
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(task.status, "done");
  assert.ok(!task.reviewer);
  assert.deepEqual(s.done, ["SPR-1-A-ONE"]);
  assert.ok(s.texts("SPR-1-A-ONE").some((x) => x.startsWith(`sheber · ${UNVERIFIED}: проверяющий rev1 не запустился`)));
});

test("нет другого агента (проверяющий на том же движке и модели) — слияние «не проверена»", async (t) => {
  const s = await setup(t, { sameEngine: true });
  s.mk("SPR-1-A-ONE");
  await runWorker(s.opts());
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "done");
  assert.deepEqual(s.roles("SPR-1-A-ONE"), ["worker:fake"]);
  assert.deepEqual(s.done, ["SPR-1-A-ONE"]);
  assert.ok(s.texts("SPR-1-A-ONE").some((x) => x.startsWith(`sheber · ${UNVERIFIED}: нет свободного другого агента-проверяющего`)));
});

test("нет проверяющих вовсе — слияние «не проверена»", async (t) => {
  const s = await setup(t, { reviewer: null });
  s.mk("SPR-1-A-ONE");
  await runWorker(s.opts());
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "done");
  assert.deepEqual(s.done, ["SPR-1-A-ONE"]);
  assert.ok(s.texts("SPR-1-A-ONE").some((x) => x.includes("нет агентов-проверяющих")));
});

test("задача без галочки — как раньше: без проверки, сразу слияние", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-PLAIN", false);
  await runWorker(s.opts());
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-PLAIN")!.status, "done");
  assert.deepEqual(s.roles("SPR-1-A-PLAIN"), ["worker:fake"]);
  assert.ok(!s.texts("SPR-1-A-PLAIN").some((x) => x.includes(VERIFY_TAKE) || x.includes(UNVERIFIED)));
  assert.deepEqual(s.done, ["SPR-1-A-PLAIN"]);
});

test("проверка прервана (задача в review без проверяющего) — следующий исполнитель доводит её до конца", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  // закрыта автором w0 (ветка задачи есть) и брошена посреди проверки
  await gitOk(s.repo, ["branch", "task/SPR-1-A-ONE"]);
  s.board.take(s.pid, "SPR-1-A-ONE", "w0");
  updateTask(s.db, s.pid, "SPR-1-A-ONE", { status: "review" });
  await runWorker(s.opts());
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(task.status, "done");
  assert.deepEqual(s.roles("SPR-1-A-ONE"), ["reviewer:fake2"], s.texts("SPR-1-A-ONE").join("\n"));
  assert.deepEqual(s.done, ["SPR-1-A-ONE"]);
});

test("с проверкой проекта (review): задачу с галочкой обычный проверяющий не берёт", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  s.board.take(s.pid, "SPR-1-A-ONE", "w0");
  updateTask(s.db, s.pid, "SPR-1-A-ONE", { status: "review" });
  assert.equal(s.board.reviewTake(s.pid, "w2"), null);
});
