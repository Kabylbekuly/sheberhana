import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { eventKind } from "../src/core/event-kind.ts";
import { isStall } from "../src/overview/attention-sql.ts";
import { git, gitOk, setGitPreflight } from "../src/git/exec.ts";
import { taskWorktree } from "../src/git/worktree.ts";
import { createCtx, prepareWorktree } from "../src/runner/worker-context.ts";
import { ChainBranchMissing } from "../src/runner/chain.ts";

async function setup(t: { after(fn: () => void): void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hold-reason-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "init"]);
  const db = openDb(":memory:");
  t.after(() => db.close());
  const project = insertProject(db, CreateProjectSchema.parse({ name: "test", path: repo }), "2026-12-04 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const id = "SPR-1-A-ONE";
  board.create(project.id, CreateTaskSchema.parse({ id, title: "test", scope: ["src/"] }));
  board.take(project.id, id, "dev");
  const logs: string[] = [];
  const ctx = createCtx({ db, board, bus, projectId: project.id, name: "dev", engine: "fake", engines: {},
    review: false, budget: {}, pollMs: 20, runStart: "2000-01-01 00:00:00", signal: new AbortController().signal,
    peers: () => [], setIdle: () => {}, onDone: async () => {}, log: (line) => logs.push(line) });
  const prefix = `не удалось создать worktree ${taskWorktree(repo, id)}`;
  async function check(expected: string, stall = true) {
    assert.equal(await prepareWorktree(ctx, id, project), null);
    const task = getTask(db, project.id, id)!;
    assert.equal(task.status, "hold");
    assert.equal(task.hold_reason, expected);
    assert.ok(logs.includes(expected), JSON.stringify(logs));
    assert.equal(listEvents(db, project.id, id).at(-1)!.kind, "hold_auto");
    assert.equal(eventKind(`HOLD: ${expected}`, "dev"), stall ? "hold_auto" : "hold");
    assert.equal(isStall(expected), stall);
  }
  return { repo, id, prefix, check };
}

test("отказ сторожа целиком доходит до паузы и журнала без двойного начала", async (t) => {
  const s = await setup(t);
  const refusal = "в настройке репозитория появилось remote.origin.url; подтвердите на странице проекта";
  t.after(setGitPreflight(async () => refusal));
  await s.check(`${s.prefix}: ${refusal}`);
});

test("настоящий stderr git worktree add доходит до паузы и журнала", async (t) => {
  const s = await setup(t);
  await gitOk(s.repo, ["branch", `task/${s.id}`]);
  const other = path.join(s.repo, "other");
  await gitOk(s.repo, ["worktree", "add", other, `task/${s.id}`]);
  const failed = await git(s.repo, ["worktree", "add", taskWorktree(s.repo, s.id), `task/${s.id}`]);
  assert.notEqual(failed.code, 0);
  assert.match(failed.stderr, /fatal:/);
  await s.check(`${s.prefix}: ${failed.stderr.replace(/\s+/g, " ").trim()}`);
});

for (const [label, error, suffix] of [
  ["без текста", new Error(), ""],
  ["иная ошибка", new Error("ошибка файловой системы"), ": ошибка файловой системы"],
  ["строка", "ошибка настройки", ": ошибка настройки"],
  ["пустое значение", undefined, ""],
  ["переводы строк", new Error("первая\r\nвторая\nтретья"), ": первая вторая третья"],
] as const) {
  test(label, async (t) => {
    const s = await setup(t);
    t.after(setGitPreflight(async () => { throw error; }));
    await s.check(s.prefix + suffix);
  });
}

test("длинная причина ограничена 600 знаками с многоточием", async (t) => {
  const s = await setup(t);
  t.after(setGitPreflight(async () => "ошибка\n".repeat(200)));
  await s.check((s.prefix + ": " + "ошибка ".repeat(200)).slice(0, 599) + "…");
});

test("ChainBranchMissing сохраняет прежний текст", async (t) => {
  const s = await setup(t);
  const reason = "звено цепочки T-0 не влито, а ветки task/T-0 нет";
  t.after(setGitPreflight(async () => { throw new ChainBranchMissing(reason); }));
  await s.check(reason, false);
});
