import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { parseTaskFile, taskFieldsFromFile } from "../src/core/taskfile.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineJob, EngineRole, EngineSession } from "../src/engines/types.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Файл задачи в формате kit/sheber. */
function taskText(id: string, extra = ""): string {
  return `---
id: ${id}
title: ${id}
status: work
owner: w1
branch: task/${id}
scope: x/**
check:
---

# ${id} — ${id}

## Цель
<!-- Одно-два предложения: что изменится для пользователя и зачем. -->

## Критерии готовности
- [ ] первое
- [ ] второе

## Итог
<!-- Заполняет исполнитель при закрытии: что сделано, какие файлы, что не вошло. -->

## Журнал
- 2026-11-25 00:00 · lead · создана
${extra}`;
}

interface Setup {
  repo: string;
  taskFile: string;
}

function setup(id: string, extra = ""): Setup {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-fake-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "checkout", "-q", "-b", `task/${id}`);
  const taskFile = path.join(root, `${id}.md`);
  fs.writeFileSync(taskFile, taskText(id, extra));
  return { repo, taskFile };
}

type Call = [string, ...unknown[]];

function recorder(): { session: EngineSession; calls: Call[] } {
  const calls: Call[] = [];
  const ok = async () => ({ ok: true, message: "" });
  const session: EngineSession = {
    note: (text) => (calls.push(["note", text]), ok()),
    hold: (reason) => (calls.push(["hold", reason]), ok()),
    done: (opts) => (calls.push(opts === undefined ? ["done"] : ["done", opts]), ok()),
    approve: (text) => (calls.push(["approve", text]), ok()),
    reject: (text) => (calls.push(["reject", text]), ok()),
  };
  return { session, calls };
}

function job(id: string, s: Setup, session: EngineSession, role: EngineRole = "worker", signal = new AbortController().signal): EngineJob {
  return {
    role,
    agent: "w1",
    taskId: id,
    taskFile: s.taskFile,
    cwd: s.repo,
    prompt: "",
    maxTurns: 10,
    mainBranch: "main",
    allowedCommands: [],
    session,
    signal,
  };
}

async function collect(it: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const out: EngineEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

/** Договор: ровно одно end и оно последнее; usage не больше одного и до end. */
function assertContract(events: EngineEvent[]): void {
  assert.ok(events.length > 0);
  assert.equal(events.filter((e) => e.type === "end").length, 1);
  assert.equal(events.at(-1)!.type, "end");
  assert.ok(events.filter((e) => e.type === "usage").length <= 1);
}

const adapter = createFakeAdapter({ delayMs: 0 });

test("имя подделки — fake, boardHelp нет", () => {
  assert.equal(adapter.name, "fake");
  assert.equal(adapter.boardHelp, undefined);
});

test("обычная задача: коммит, отчёт, done, события step…, usage, end", async () => {
  const id = "SPR-1-A-ONE";
  const s = setup(id);
  const { session, calls } = recorder();
  const events = await collect(adapter.run(job(id, s, session)));
  assertContract(events);

  assert.equal(git(s.repo, "log", "-1", "--format=%s"), id);
  assert.equal(fs.readFileSync(path.join(s.repo, "shared.txt"), "utf8").trim(), id);
  assert.equal(git(s.repo, "status", "--porcelain"), "");

  const text = fs.readFileSync(s.taskFile, "utf8");
  assert.match(text, /## Итог\nсделано\n/);
  assert.ok(!text.includes("- [ ]"));
  assert.ok(text.includes("- [x] первое"));

  assert.deepEqual(calls, [["done"]]);

  const types = events.map((e) => e.type);
  const usageAt = types.indexOf("usage");
  assert.ok(usageAt > 0);
  assert.equal(usageAt, types.length - 2);
  assert.equal(types.at(-1), "end");
  assert.ok(types.slice(0, usageAt).every((t) => t === "step" || t === "text"));
  assert.ok(types.slice(0, usageAt).includes("text"));
  assert.ok(events.some((e) => e.type === "step" && e.tool === "git"));
  assert.deepEqual(events[usageAt], {
    type: "usage",
    status: "ok",
    turns: 5,
    input: 100,
    output: 50,
    cache_read: 1000,
    cache_write: 200,
    cost_usd: 0.25,
    model: "fake-1",
  });
  assert.deepEqual(events.at(-1), { type: "end", exit_code: 0 });
});

test("CRASH: end с кодом 3 без usage", async () => {
  const id = "SPR-1-C-CRASH";
  const s = setup(id);
  const { session, calls } = recorder();
  const events = await collect(adapter.run(job(id, s, session)));
  assertContract(events);
  assert.ok(!events.some((e) => e.type === "usage"));
  const end = events.at(-1)!;
  assert.ok(end.type === "end" && end.exit_code === 3);
  assert.deepEqual(calls, []);
});

test("QUIT: done не вызван, коммитов нет", async () => {
  const id = "SPR-1-C-QUIT";
  const s = setup(id);
  const { session, calls } = recorder();
  const events = await collect(adapter.run(job(id, s, session)));
  assertContract(events);
  assert.deepEqual(calls, []);
  assert.equal(git(s.repo, "log", "-1", "--format=%s"), "init");
  assert.deepEqual(events.at(-1), { type: "end", exit_code: 0 });
});

test("-V-OK: свой файл, коммит, done({review: false}); -V- без OK — done()", async () => {
  for (const [id, want] of [
    ["SPR-1-V-OK", ["done", { review: false }]],
    ["SPR-1-V-TWO", ["done"]],
  ] as const) {
    const s = setup(id);
    const { session, calls } = recorder();
    const events = await collect(adapter.run(job(id, s, session)));
    assertContract(events);
    assert.deepEqual(calls, [want]);
    assert.ok(fs.existsSync(path.join(s.repo, `${id}.txt`)));
    assert.equal(git(s.repo, "log", "-1", "--format=%s"), id);
    assert.match(fs.readFileSync(s.taskFile, "utf8"), /## Итог\nсделано/);
  }
});

test("NOREPORT: коммит и done без отчёта", async () => {
  const id = "SPR-1-E-NOREPORT";
  const s = setup(id);
  const { session, calls } = recorder();
  assertContract(await collect(adapter.run(job(id, s, session))));
  assert.deepEqual(calls, [["done"]]);
  assert.equal(git(s.repo, "log", "-1", "--format=%s"), "n");
  assert.ok(fs.readFileSync(s.taskFile, "utf8").includes("- [ ]"));
});

test("BAD: shared.txt = bad, коммит, отчёт, done", async () => {
  const id = "SPR-1-D-BAD";
  const s = setup(id);
  const { session, calls } = recorder();
  assertContract(await collect(adapter.run(job(id, s, session))));
  assert.deepEqual(calls, [["done"]]);
  assert.equal(fs.readFileSync(path.join(s.repo, "shared.txt"), "utf8").trim(), "bad");
  assert.equal(git(s.repo, "log", "-1", "--format=%s"), "bad");
});

test("СЛИЯНИЕ НЕ ПРОШЛО: подтягивает main и закрывает", async () => {
  const id = "SPR-1-F-SAME";
  const s = setup(id, "- 2026-11-25 00:01 · sheber · СЛИЯНИЕ НЕ ПРОШЛО\n");
  git(s.repo, "checkout", "-q", "main");
  fs.writeFileSync(path.join(s.repo, "main.txt"), "m\n");
  git(s.repo, "add", "-A");
  git(s.repo, "commit", "-q", "-m", "on main");
  git(s.repo, "checkout", "-q", `task/${id}`);
  const { session, calls } = recorder();
  const events = await collect(adapter.run(job(id, s, session)));
  assertContract(events);
  assert.deepEqual(events.at(-1), { type: "end", exit_code: 0 });
  assert.ok(fs.existsSync(path.join(s.repo, "main.txt")));
  assert.deepEqual(calls, [["done"]]);

  // слияние не вышло (нет такой ветки) — end с кодом 1
  const bad = recorder();
  const events2 = await collect(adapter.run({ ...job(id, s, bad.session), mainBranch: "nope" }));
  assertContract(events2);
  const end = events2.at(-1)!;
  assert.ok(end.type === "end" && end.exit_code === 1);
  assert.deepEqual(bad.calls, []);
});

test("проверяющий: approve, NODECIDE, REJECT без и с «ВОЗВРАЩЕНА С ПРОВЕРКИ»", async () => {
  const cases: [string, string, Call[]][] = [
    ["SPR-1-G-ONE", "", [["approve", "годится"]]],
    ["SPR-1-G-NODECIDE", "", []],
    ["SPR-1-G-REJECT", "", [["reject", "поправь"]]],
    ["SPR-1-G-REJECT", "- 2026-11-25 00:02 · r1 · ВОЗВРАЩЕНА С ПРОВЕРКИ: поправь\n", [["approve", "исправлено"]]],
  ];
  for (const [id, extra, want] of cases) {
    const s = setup(id, extra);
    const { session, calls } = recorder();
    const events = await collect(adapter.run(job(id, s, session, "reviewer")));
    assertContract(events);
    assert.ok(events.some((e) => e.type === "usage"));
    assert.deepEqual(events.at(-1), { type: "end", exit_code: 0 });
    assert.deepEqual(calls, want, id);
  }
});

test("ошибки session подделка глотает", async () => {
  const id = "SPR-1-A-ERR";
  const s = setup(id);
  const fail = async (): Promise<{ ok: boolean; message: string }> => {
    throw new Error("доска недоступна");
  };
  const session: EngineSession = { note: fail, hold: fail, done: fail, approve: fail, reject: fail };
  const events = await collect(adapter.run(job(id, s, session)));
  assertContract(events);
  assert.deepEqual(events.at(-1), { type: "end", exit_code: 0 });
  const r = await collect(adapter.run(job(id, s, session, "reviewer")));
  assert.deepEqual(r.at(-1), { type: "end", exit_code: 0 });
});

test("SLOW: отмена через 100 мс — быстро end {exit_code: null} без usage и коммитов", async () => {
  const id = "SPR-1-H-SLOW";
  const s = setup(id);
  const { session, calls } = recorder();
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const t0 = Date.now();
  const events = await collect(createFakeAdapter().run(job(id, s, session, "worker", ac.signal)));
  assert.ok(Date.now() - t0 < 2000);
  assertContract(events);
  assert.ok(!events.some((e) => e.type === "usage"));
  assert.deepEqual(events.at(-1), { type: "end", exit_code: null, error: "остановлен" });
  assert.deepEqual(calls, []);
  assert.equal(git(s.repo, "log", "-1", "--format=%s"), "init");
});

/** Задание поддельного lead без задачи; outDir ещё не создан. */
function leadJob(prompt: string, outDir: string | undefined, session: EngineSession, signal = new AbortController().signal): EngineJob {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-fake-lead-"));
  const j: EngineJob = {
    role: "lead",
    agent: "lead",
    taskId: null,
    taskFile: null,
    cwd: root,
    prompt,
    maxTurns: 10,
    mainBranch: "main",
    allowedCommands: [],
    session,
    signal,
  };
  if (outDir !== undefined) j.outDir = outDir;
  return j;
}

function planDir(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-plan-")), "plan", "SPR-900");
}

test("поддельный lead: пишет две разбираемые задачи, SUMMARY и QUESTIONS; step на файл, text, usage, end 0", async () => {
  const out = planDir();
  const { session, calls } = recorder();
  const events = await collect(adapter.run(leadJob("спланируй", out, session)));
  assertContract(events);
  assert.deepEqual(fs.readdirSync(out).sort(), ["QUESTIONS.md", "SPR-900-FAKE-ADD_A.md", "SPR-900-FAKE-ADD_B.md", "SUMMARY.md"]);

  const a = parseTaskFile(fs.readFileSync(path.join(out, "SPR-900-FAKE-ADD_A.md"), "utf8"));
  assert.equal(a.fields.id, "SPR-900-FAKE-ADD_A");
  assert.equal(a.fields.title, "Подделка: файл A");
  assert.equal(a.fields.priority, "P1");
  assert.equal(a.fields.scope, "fake-a.txt");
  assert.equal(a.fields.depends_on, "");
  assert.equal(a.fields.check, "");
  assert.equal(a.fields.complexity, "easy");
  assert.ok(a.body.startsWith("## Цель"));
  for (const h of ["## Контекст", "## Что сделать", "## Критерии готовности", "## Как проверить", "## Итог"]) assert.ok(a.body.includes(h), h);
  assert.ok(a.body.includes("- [ ] создать fake-a.txt"));
  assert.ok(a.body.includes("- [ ] файл fake-a.txt есть"));
  const fa = taskFieldsFromFile(a.fields);
  assert.deepEqual(fa.scope, ["fake-a.txt"]);
  assert.deepEqual(fa.depends_on, []);

  const b = parseTaskFile(fs.readFileSync(path.join(out, "SPR-900-FAKE-ADD_B.md"), "utf8"));
  assert.equal(b.fields.id, "SPR-900-FAKE-ADD_B");
  const fb = taskFieldsFromFile(b.fields);
  assert.deepEqual(fb.scope, ["fake-b.txt"]);
  assert.deepEqual(fb.depends_on, ["SPR-900-FAKE-ADD_A"]);

  assert.match(fs.readFileSync(path.join(out, "SUMMARY.md"), "utf8"), /Предложено задач: 2\./);
  const q = fs.readFileSync(path.join(out, "QUESTIONS.md"), "utf8").trim();
  assert.ok(q.length > 0 && !q.includes("\n"));

  const types = events.map((e) => e.type);
  assert.deepEqual(types, ["step", "step", "step", "step", "text", "usage", "end"]);
  assert.deepEqual(events.at(-1), { type: "end", exit_code: 0 });
  assert.deepEqual(calls, []);
});

test("поддельный lead FAKE_PLAN_EMPTY: только SUMMARY.md, usage, end 0", async () => {
  const out = planDir();
  const events = await collect(adapter.run(leadJob("план FAKE_PLAN_EMPTY", out, recorder().session)));
  assertContract(events);
  assert.deepEqual(fs.readdirSync(out), ["SUMMARY.md"]);
  assert.deepEqual(events.map((e) => e.type), ["step", "usage", "end"]);
  assert.deepEqual(events.at(-1), { type: "end", exit_code: 0 });
});

test("поддельный lead FAKE_PLAN_CRASH: end 3 с ошибкой, без usage и файлов", async () => {
  const out = planDir();
  const events = await collect(adapter.run(leadJob("FAKE_PLAN_CRASH", out, recorder().session)));
  assertContract(events);
  assert.ok(!events.some((e) => e.type === "usage"));
  const end = events.at(-1)!;
  assert.ok(end.type === "end" && end.exit_code === 3 && !!end.error);
  assert.ok(!fs.existsSync(out) || fs.readdirSync(out).length === 0);
});

test("поддельный lead FAKE_PLAN_SLOW: отмена — быстрый end {exit_code: null}, без usage и файлов", async () => {
  const out = planDir();
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const t0 = Date.now();
  const events = await collect(adapter.run(leadJob("FAKE_PLAN_SLOW", out, recorder().session, ac.signal)));
  assert.ok(Date.now() - t0 < 2000);
  assertContract(events);
  assert.ok(events.some((e) => e.type === "step" && e.text === "жду остановки"));
  assert.ok(!events.some((e) => e.type === "usage"));
  assert.deepEqual(events.at(-1), { type: "end", exit_code: null, error: "остановлен" });
  assert.ok(!fs.existsSync(out));
});

test("lead без outDir и без задачи (проверка связи): по-прежнему usage + end 0", async () => {
  const events = await collect(adapter.run(leadJob("FAKE_PLAN_CRASH", undefined, recorder().session)));
  assert.deepEqual(events.map((e) => e.type), ["usage", "end"]);
  assert.deepEqual(events.at(-1), { type: "end", exit_code: 0 });
});

test("отмена до начала — сразу end {exit_code: null}", async () => {
  const id = "SPR-1-A-ONE";
  const s = setup(id);
  const { session, calls } = recorder();
  const ac = new AbortController();
  ac.abort();
  const events = await collect(createFakeAdapter({ delayMs: 10_000 }).run(job(id, s, session, "worker", ac.signal)));
  assert.deepEqual(events, [{ type: "end", exit_code: null, error: "остановлен" }]);
  assert.deepEqual(calls, []);
});
