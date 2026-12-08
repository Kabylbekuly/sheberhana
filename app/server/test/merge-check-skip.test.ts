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
import { gitOk } from "../src/git/exec.ts";
import { ensureTaskWorktree, taskWorktree } from "../src/git/worktree.ts";
import type { CheckResult, runCheck } from "../src/runner/check.ts";
import { createMergeQueue, rememberCheckedTree, treeOf } from "../src/runner/merge-queue.ts";
import { durationText, hitsText, mainOverlap } from "../src/runner/merge-checked.ts";

// SPR-70: очередь слияния не перепроверяет задачу, если main ушёл вперёд не по её файлам. Настоящий git-репозиторий;
// проверка слитого дерева подменена (deps.check) — видно, шла ли она; настоящий runCheck в песочнице исполнителя не идёт.

const T0 = "2026-12-07 10:00";
const OK: CheckResult = { ok: true, skipped: false, output: "" };
const FAIL: CheckResult = { ok: false, skipped: false, output: "ℹ fail 1", failed: ["тест А"] };

async function commit(dir: string, files: Record<string, string>, msg: string) {
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  await gitOk(dir, ["add", "."]);
  await gitOk(dir, ["commit", "-q", "-m", msg]);
}

async function setup(t: { after: (fn: () => void) => void }, project: Record<string, unknown> = {}, script: CheckResult[] = []) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-skip-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  // общий файл: задача правит первую строку, main — последнюю, слияние без конфликта
  await commit(repo, { "base.txt": "base\n", "shared.txt": "1\n2\n3\n4\n5\n6\n7\n", "app/package.json": "{}\n" }, "first");
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, ...project }), T0).id;
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  const calls: string[] = [];
  let delayMs = 0;
  const check: typeof runCheck = async (dir, command) => {
    calls.push(command);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    return script.shift() ?? OK;
  };
  const queue = createMergeQueue({ db, board, check, fullCheck: async () => OK });
  // задача: коммит в своей ветке, done, дерево ветки — как прошедшее проверку при done (если checked)
  const makeDone = async (id: string, files: Record<string, string>, checked = true) => {
    const wt = await ensureTaskWorktree(repo, id);
    await commit(wt.path, files, "work " + id);
    board.create(pid, CreateTaskSchema.parse({ id, title: "Задача " + id, scope: Object.keys(files), check: "npm test", strict_tests: true }));
    board.take(pid, id, "dev-1");
    await board.done(pid, id, { force: true, review: false, guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: true, output: "" }) } });
    if (checked) rememberCheckedTree(db, pid, await treeOf(taskWorktree(repo, id)));
  };
  const onMain = (files: Record<string, string>) => commit(repo, files, "main moves");
  const texts = (id: string) => listEvents(db, pid, id).map((e) => e.text);
  return { db, pid, repo, queue, calls, makeDone, onMain, texts, slow: (ms: number) => (delayMs = ms) };
}

const ID = "SPR-70-X-TASK";

test("main ушёл вперёд по другим файлам — слияние без перепроверки, заметка в журнале", async (t) => {
  const s = await setup(t, {}, [FAIL]);
  await s.makeDone(ID, { "task.txt": "x\n", "shared.txt": "один\n2\n3\n4\n5\n6\n7\n" });
  await s.onMain({ "other.txt": "y\n", "docs/readme.md": "z\n" });
  const r = await s.queue.mergeOne(s.pid, ID);
  assert.equal(r.result, "merged", r.message);
  assert.deepEqual(s.calls, []);
  const notes = s.texts(ID).filter((x) => x.startsWith("перепроверка"));
  assert.deepEqual(notes, ["перепроверка пропущена: правки main не пересекаются (файлов в main с базы задачи: 2; проверка при done прошла)"]);
  // слитое дерево непроверено — в память проверенных его не кладём
  assert.ok(getTask(s.db, s.pid, ID)!.merged);
});

test("main правил тот же файл — проверка как раньше; упала — задача возвращается", async (t) => {
  const s = await setup(t, {}, [FAIL]);
  await s.makeDone(ID, { "shared.txt": "один\n2\n3\n4\n5\n6\n7\n" });
  await s.onMain({ "shared.txt": "1\n2\n3\n4\n5\n6\nсемь\n" });
  const r = await s.queue.mergeOne(s.pid, ID);
  assert.equal(r.result, "bounced");
  assert.deepEqual(s.calls, ["npm test"]);
  const note = s.texts(ID).find((x) => x.startsWith("перепроверка"));
  assert.match(note ?? "", /^перепроверка: main задел shared\.txt \(файл задачи\) — проверка при слиянии не прошла за \d+ с$/);
});

test("main задел conflict_zones проекта — проверка идёт", async (t) => {
  const s = await setup(t, { conflict_zones: ["app/server/src/db/"] });
  await s.makeDone(ID, { "task.txt": "x\n" });
  await s.onMain({ "app/server/src/db/schema.ts": "y\n", "free.txt": "z\n" });
  const r = await s.queue.mergeOne(s.pid, ID);
  assert.equal(r.result, "merged", r.message);
  assert.deepEqual(s.calls, ["npm test"]);
  const note = s.texts(ID).find((x) => x.startsWith("перепроверка"));
  assert.match(note ?? "", /^перепроверка: main задел app\/server\/src\/db\/schema\.ts \(conflict_zones\) — проверка при слиянии прошла за \d+ с$/);
  assert.doesNotMatch(note ?? "", /free\.txt/);
});

test("main правил package.json или package-lock.json — проверка идёт", async (t) => {
  for (const file of ["app/package.json", "package-lock.json"]) {
    await t.test(file, async (t2) => {
      const s = await setup(t2);
      await s.makeDone(ID, { "task.txt": "x\n" });
      await s.onMain({ [file]: '{"v":2}\n' });
      const r = await s.queue.mergeOne(s.pid, ID);
      assert.equal(r.result, "merged", r.message);
      assert.deepEqual(s.calls, ["npm test"]);
      assert.ok(s.texts(ID).includes(`перепроверка: main задел ${file} (зависимости) — проверка при слиянии прошла за 0 с`), s.texts(ID).join("\n"));
    });
  }
});

test("проверка при done на ветке задачи не записана — проверка идёт, даже если main не пересекается", async (t) => {
  const s = await setup(t, {}, [FAIL]);
  await s.makeDone(ID, { "task.txt": "x\n" }, false);
  await s.onMain({ "other.txt": "y\n" });
  const r = await s.queue.mergeOne(s.pid, ID);
  assert.equal(r.result, "bounced");
  assert.deepEqual(s.calls, ["npm test"]);
  assert.ok(s.texts(ID).some((x) => x.startsWith("перепроверка: проверка при done на ветке задачи не записана — проверка при слиянии не прошла за ")));
});

test("merge_check проекта не ослабляется: непересекающиеся правки всё равно проверяются", async (t) => {
  const s = await setup(t, { merge_check: "npm run t" });
  await s.makeDone(ID, { "task.txt": "x\n" });
  await s.onMain({ "other.txt": "y\n" });
  const r = await s.queue.mergeOne(s.pid, ID);
  assert.equal(r.result, "merged", r.message);
  assert.deepEqual(s.calls, ["npm run t"]);
  assert.ok(s.texts(ID).some((x) => x.startsWith("перепроверка: merge_check проекта — проверка при слиянии прошла за ")));
});

test("длительность проверки при слиянии — в журнале задачи", async (t) => {
  const s = await setup(t);
  s.slow(1100);
  await s.makeDone(ID, { "shared.txt": "один\n2\n3\n4\n5\n6\n7\n" });
  await s.onMain({ "shared.txt": "1\n2\n3\n4\n5\n6\nсемь\n" });
  assert.equal((await s.queue.mergeOne(s.pid, ID)).result, "merged");
  // проверка шла не меньше секунды — в заметке не «0 с»
  const note = s.texts(ID).find((x) => x.startsWith("перепроверка")) ?? "";
  assert.match(note, /^перепроверка: main задел shared\.txt \(файл задачи\) — проверка при слиянии прошла за [1-9]\d* с$/);
});

test("main не сдвигался и дерево проверено при done — ни проверки, ни заметки", async (t) => {
  const s = await setup(t, {}, [FAIL]);
  await s.makeDone(ID, { "task.txt": "x\n" });
  assert.equal((await s.queue.mergeOne(s.pid, ID)).result, "merged");
  assert.deepEqual(s.calls, []);
  assert.equal(s.texts(ID).filter((x) => x.startsWith("перепроверка")).length, 0);
});

test("mainOverlap: не коммит слияния — null; пересечения размечены по причинам", async (t) => {
  const s = await setup(t);
  assert.equal(await mainOverlap(s.repo, []), null);
  const zones = ["shared.txt"];
  await s.makeDone(ID, { "shared.txt": "один\n2\n3\n4\n5\n6\n7\n" });
  await s.onMain({ "shared.txt": "1\n2\n3\n4\n5\n6\nсемь\n", "x/package.json": "{}\n" });
  const wt = taskWorktree(s.repo, ID);
  await gitOk(wt, ["merge", "-q", "--no-ff", "-m", "m", "main"]);
  // в копии задачи HEAD^1 — ветка задачи, HEAD^2 — main: для функции «main» — первый родитель
  const o = await mainOverlap(wt, zones);
  assert.ok(o);
  assert.equal(o.mainFiles, 1);
  assert.deepEqual(o.hits, ["shared.txt (файл задачи, conflict_zones)"]);
});

test("durationText и hitsText", () => {
  assert.equal(durationText(0), "0 с");
  assert.equal(durationText(1499), "1 с");
  assert.equal(durationText(59_600), "1 мин 0 с");
  assert.equal(durationText(185_000), "3 мин 5 с");
  assert.equal(durationText(-5), "0 с");
  assert.equal(hitsText(["a", "b"]), "main задел a, b");
  assert.equal(hitsText(["1", "2", "3", "4", "5", "6", "7"]), "main задел 1, 2, 3, 4, 5 и ещё 2");
});
