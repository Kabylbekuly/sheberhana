import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getProject, insertProject, updateProject } from "../src/db/projects.ts";
import { getSetting, setSetting } from "../src/db/settings.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { redactProject } from "../src/auth/guard.ts";
import { gitOk } from "../src/git/exec.ts";
import { ensureTaskWorktree, taskWorktree } from "../src/git/worktree.ts";
import type { CheckResult, runCheck } from "../src/runner/check.ts";
import {
  createMergeQueue,
  flakyNote,
  isTreeChecked,
  mergeCheckNote,
  rememberCheckedTree,
  treeOf,
} from "../src/runner/merge-queue.ts";

// SPR-62: merge_check проекта — тесты на слитом дереве каждой задачи; повтор при падении делает сам runCheck (SPR-70).
// Проверка слитого дерева подменена сценарием (deps.check): исполнитель сам в песочнице, и настоящий runCheck
// внутри него отказывает в запуске; сценарий заодно видит, в какой папке, какой командой и в каком слоте шёл прогон.

const T0 = "2026-12-03 10:00";
const OK: CheckResult = { ok: true, skipped: false, output: "" };
const FAIL = (failed: string[], output = "ℹ fail 1"): CheckResult => ({ ok: false, skipped: false, output, failed });

interface Call { dir: string; command: string; limit: number | undefined }

async function setup(t: { after: (fn: () => void) => void }, mergeCheck = "", script: CheckResult[] = []) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-mc-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, merge_check: mergeCheck }), T0).id;
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  let fullRuns = 0;
  const calls: Call[] = [];
  const check: typeof runCheck = async (dir, command, opts = {}) => {
    calls.push({ dir, command, limit: opts.limit?.() });
    return script.shift() ?? OK;
  };
  const queue = createMergeQueue({ db, board, check, fullCheck: async () => (fullRuns++, OK) });
  const makeDone = async (id: string, extra: Record<string, unknown> = {}) => {
    const wt = await ensureTaskWorktree(repo, id);
    fs.writeFileSync(path.join(wt.path, `${id}.txt`), id + "\n");
    await gitOk(wt.path, ["add", "."]);
    await gitOk(wt.path, ["commit", "-q", "-m", "work " + id]);
    board.create(pid, CreateTaskSchema.parse({ id, title: "Задача " + id, scope: [`${id}.txt`], strict_tests: true, ...extra }));
    board.take(pid, id, "dev-1");
    await board.done(pid, id, { force: true, review: false, guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: true, output: "" }) } });
  };
  // дерево, прошедшее проверку закрытия (как /done: запись без команды)
  const checkedAtDone = async (id: string) => rememberCheckedTree(db, pid, await treeOf(taskWorktree(repo, id)));
  const texts = (id: string) => listEvents(db, pid, id).map((e) => `${e.who} · ${e.text}`);
  const mergeDir = path.join(root, "proj-wt", ".merge");
  return { db, pid, repo, queue, makeDone, checkedAtDone, texts, calls, script, mergeDir, full: { get runs() { return fullRuns; } } };
}

test("merge_check: хранится, по умолчанию пусто, меняется и сбрасывается; старая строка читается с пустым", () => {
  const db = openDb(":memory:");
  const plain = insertProject(db, CreateProjectSchema.parse({ name: "a", path: "/tmp/sheberhana-mc-a" }), T0);
  assert.equal(plain.merge_check, "");
  const withCmd = insertProject(db, CreateProjectSchema.parse({ name: "b", path: "/tmp/sheberhana-mc-b", merge_check: "npm test" }), T0);
  assert.equal(withCmd.merge_check, "npm test");
  assert.equal(updateProject(db, plain.id, { merge_check: "npm run t" })!.merge_check, "npm run t");
  assert.equal(updateProject(db, plain.id, { name: "a2" })!.merge_check, "npm run t");
  assert.equal(updateProject(db, plain.id, { merge_check: "" })!.merge_check, "");
  // строка без колонки в INSERT (как старые записи после миграции) читается с пустым значением
  db.prepare(
    "INSERT INTO projects (name, path, main_branch, check_cmd, setup, conflict_zones, commands, review, auto_merge, created) VALUES ('c', '/tmp/sheberhana-mc-c', 'main', '', '', '[]', '[]', 0, 0, ?)",
  ).run(T0);
  const old = db.prepare("SELECT id FROM projects WHERE name = 'c'").get() as { id: number };
  assert.equal(getProject(db, old.id)!.merge_check, "");
  assert.equal(getProject(db, withCmd.id)!.merge_check, "npm test");
});

test("merge_check скрыт от человека, как check_fast", () => {
  const out = redactProject({ id: 1, name: "a", path: "/x", check: "c", setup: "s", merge_check: "npm test", check_fast: "f" });
  assert.equal(out.merge_check, "");
  assert.equal(out.check_fast, "");
  assert.ok(!("merge_check" in redactProject({ id: 1, path: "/x" })));
});

test("проверенное дерево: запись с командой засчитывает только та же команда, запись без команды — только без", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  rememberCheckedTree(db, 1, "aaa");
  assert.equal(isTreeChecked(db, 1, "aaa"), true);
  assert.equal(isTreeChecked(db, 1, "aaa", "npm test"), false);
  rememberCheckedTree(db, 1, "bbb", "npm test");
  assert.equal(isTreeChecked(db, 1, "bbb", "npm test"), true);
  assert.equal(isTreeChecked(db, 1, "bbb", "npm run other"), false);
  assert.equal(isTreeChecked(db, 1, "bbb"), false);
  // повторная запись не дублирует
  rememberCheckedTree(db, 1, "bbb", "npm test");
  assert.deepEqual(JSON.parse(getSetting(db, "checked_trees:1")!), ["aaa", "bbb\tnpm test"]);
  assert.equal(isTreeChecked(db, 1, "", "npm test"), false);
});

test("с merge_check слияние гоняет его в слоте полных проверок, даже если дерево прошло проверку при закрытии", async (t) => {
  const s = await setup(t, "npm test");
  await s.makeDone("SPR-1-X-A", { check: "false" });
  await s.checkedAtDone("SPR-1-X-A");
  const r = await s.queue.mergeOne(s.pid, "SPR-1-X-A");
  assert.equal(r.result, "merged", r.message);
  assert.equal(s.calls.length, 1);
  // команда проекта, а не check задачи; в копии слияния
  assert.equal(s.calls[0]!.command, "npm test");
  assert.equal(s.calls[0]!.dir, s.mergeDir);
  assert.equal(typeof s.calls[0]!.limit, "number");
  assert.ok(JSON.parse(getSetting(s.db, `checked_trees:${s.pid}`)!).some((e: string) => e.endsWith("\tnpm test")));
  assert.ok(!s.texts("SPR-1-X-A").some((x) => x.includes("нестабильные")));
});

test("с merge_check дерево, уже прошедшее его при слиянии, повторно не проверяется", async (t) => {
  const s = await setup(t, "npm test");
  await s.makeDone("SPR-1-X-S");
  // слитое дерево = дерево ветки задачи (основная не менялась): запоминаем его как проверенное merge_check
  rememberCheckedTree(s.db, s.pid, await treeOf(taskWorktree(s.repo, "SPR-1-X-S")), "npm test");
  assert.equal((await s.queue.mergeOne(s.pid, "SPR-1-X-S")).result, "merged");
  assert.equal(s.calls.length, 0);
});

test("без merge_check прежнее поведение: проверенное при закрытии дерево не перепроверяется, иначе — check задачи без повтора", async (t) => {
  const s = await setup(t, "", [FAIL(["x"])]);
  await s.makeDone("SPR-1-X-B", { check: "task-check" });
  await s.checkedAtDone("SPR-1-X-B");
  assert.equal((await s.queue.mergeOne(s.pid, "SPR-1-X-B")).result, "merged");
  assert.equal(s.calls.length, 0);
  await s.makeDone("SPR-1-X-C", { check: "task-check" });
  assert.equal((await s.queue.mergeOne(s.pid, "SPR-1-X-C")).result, "bounced");
  assert.deepEqual(s.calls.map((c) => c.command), ["task-check"]);
  const texts = s.texts("SPR-1-X-C");
  assert.match(texts.at(-2)!, /СЛИЯНИЕ НЕ ПРОШЛО: после слияния/);
  assert.match(texts.at(-1)!, /^sheber · проверка при слиянии не прошла — упали: x\n/);
});

// runCheck сам повторяет упавшие файлы отдельно и затем проверку целиком (check.ts); прошёл так — в результате flaky
const FLAKY = (files: string[]): CheckResult => ({ ok: true, skipped: false, output: `нестабильные тесты: ${files.join("; ")}`, flaky: files });

test("merge_check прошёл после отдельного повтора файлов: задача влита, внешнего повтора нет, в журнале — файлы из flaky", async (t) => {
  const s = await setup(t, "npm test", [FLAKY(["server/test/rooms.test.ts", "web/src/preview.test.tsx"]), FAIL(["лишний повтор"])]);
  await s.makeDone("SPR-1-X-F");
  const r = await s.queue.mergeOne(s.pid, "SPR-1-X-F");
  assert.equal(r.result, "merged", r.message);
  assert.equal(s.calls.length, 1);
  assert.ok(getTask(s.db, s.pid, "SPR-1-X-F")!.merged);
  const texts = s.texts("SPR-1-X-F");
  const note = "sheber · нестабильные тесты: server/test/rooms.test.ts; web/src/preview.test.tsx — проверка при слиянии упала, файлы прошли при отдельном повторе, повтор всей проверки прошёл";
  assert.ok(texts.includes(note), texts.join("\n"));
  assert.equal(texts.filter((x) => x.includes("нестабильные")).length, 1);
  assert.ok(JSON.parse(getSetting(s.db, `checked_trees:${s.pid}`)!).some((e: string) => e.endsWith("\tnpm test")));
});

test("проверка задачи без merge_check тоже пишет нестабильные файлы из flaky", async (t) => {
  const s = await setup(t, "", [FLAKY(["server/test/a.test.ts"])]);
  await s.makeDone("SPR-1-X-T", { check: "task-check" });
  assert.equal((await s.queue.mergeOne(s.pid, "SPR-1-X-T")).result, "merged");
  assert.deepEqual(s.calls.map((c) => c.command), ["task-check"]);
  assert.ok(s.texts("SPR-1-X-T").includes(`sheber · ${flakyNote(["server/test/a.test.ts"])}`));
});

test("прошёл с первого раза, пустой flaky — заметки о нестабильных нет", async (t) => {
  const s = await setup(t, "npm test", [{ ...OK, flaky: [] }]);
  await s.makeDone("SPR-1-X-E");
  assert.equal((await s.queue.mergeOne(s.pid, "SPR-1-X-E")).result, "merged");
  assert.ok(!s.texts("SPR-1-X-E").some((x) => x.includes("нестабильные")));
  assert.match(flakyNote([]), /^нестабильные тесты: имена тестов не выделены/);
});

test("merge_check упал (typecheck или таймаут без имён): один прогон, без внешнего повтора — возврат", async (t) => {
  const s = await setup(t, "npm test", [{ ok: false, skipped: false, output: "error TS2322: ..." }, OK]);
  await s.makeDone("SPR-1-X-N");
  assert.equal((await s.queue.mergeOne(s.pid, "SPR-1-X-N")).result, "bounced");
  assert.equal(s.calls.length, 1);
  assert.ok(!s.texts("SPR-1-X-N").some((x) => x.includes("нестабильные")));
});

test("merge_check упал: возврат, заметка — упало при слиянии, не при закрытии, с тестами и выводом", async (t) => {
  const s = await setup(t, "npm test", [FAIL(["форма: занятый ID"], "строка\nℹ fail 1"), OK]);
  await s.makeDone("SPR-1-X-D");
  await s.checkedAtDone("SPR-1-X-D");
  const before = (await gitOk(s.repo, ["rev-parse", "main"])).stdout;
  const r = await s.queue.mergeOne(s.pid, "SPR-1-X-D");
  assert.equal(r.result, "bounced");
  assert.equal(s.calls.length, 1);
  assert.equal((await gitOk(s.repo, ["rev-parse", "main"])).stdout, before);
  assert.equal(getTask(s.db, s.pid, "SPR-1-X-D")!.status, "new");
  const texts = s.texts("SPR-1-X-D");
  assert.match(texts.at(-2)!, /СЛИЯНИЕ НЕ ПРОШЛО: после слияния/);
  const note = texts.at(-1)!;
  assert.match(note, /^sheber · тесты при слиянии \(merge_check .*не при закрытии\) не прошли — упали: форма: занятый ID\n/);
  assert.match(note, /конец вывода проверки:\nстрока\nℹ fail 1$/);
  assert.ok(!texts.some((x) => x.includes("нестабильные")));
  // упавшее слитое дерево не запомнено ни с командой, ни без: в списке только дерево ветки, записанное до слияния
  const stored: string[] = JSON.parse(getSetting(s.db, `checked_trees:${s.pid}`) ?? "[]");
  assert.equal(stored.length, 1, stored.join(" | "));
  assert.ok(!stored.some((e) => e.includes("\t")), stored.join(" | "));
  assert.deepEqual(stored, [await treeOf(taskWorktree(s.repo, "SPR-1-X-D"))]);
});

test("mergeCheckNote для merge_check пишется и без вывода; без merge_check — пусто, как раньше", () => {
  assert.equal(mergeCheckNote("", [], false), "");
  assert.match(mergeCheckNote("", [], true), /^тесты при слиянии \(merge_check .*\) не прошли$/);
});

test("у проекта с merge_check фоновый полный прогон не запускается; без него — запускается", async (t) => {
  const s = await setup(t, "npm test");
  setSetting(s.db, "full_check_every", "1");
  await s.makeDone("SPR-1-X-G1");
  assert.equal((await s.queue.mergeOne(s.pid, "SPR-1-X-G1")).result, "merged");
  await s.queue.idle();
  assert.equal(s.full.runs, 0);
  // счётчик слияний идёт как раньше
  assert.equal(JSON.parse(getSetting(s.db, `full_check:${s.pid}`)!).count, 1);
  updateProject(s.db, s.pid, { merge_check: "" });
  await s.makeDone("SPR-1-X-G2");
  assert.equal((await s.queue.mergeOne(s.pid, "SPR-1-X-G2")).result, "merged");
  await s.queue.idle();
  assert.equal(s.full.runs, 1);
});
