import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getSetting, setSetting } from "../src/db/settings.ts";
import { getTask, listEvents, listTasks } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { ensureTaskWorktree, taskWorktree } from "../src/git/worktree.ts";
import type { CheckResult } from "../src/runner/check.ts";
import { DEFAULT_FULL_CHECK_EVERY, createMergeQueue, failureSignature, getFullCheckEvery, rememberCheckedTree, treeOf } from "../src/runner/merge-queue.ts";

const T0 = "2026-11-30 10:00";

async function setup(t: { after: (fn: () => void) => void }, fullCheck?: (n: number) => Promise<CheckResult>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-mq2-")));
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
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo }), T0).id;
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  let runs = 0;
  const queue = createMergeQueue({ db, board, ...(fullCheck ? { fullCheck: () => fullCheck(++runs) } : {}) });
  const full = { get runs() { return runs; } };
  // задача: коммит в своей ветке и доведение до done без проверки
  const makeDone = async (id: string, extra: Record<string, unknown> = {}) => {
    const wt = await ensureTaskWorktree(repo, id);
    fs.writeFileSync(path.join(wt.path, `${id}.txt`), id + "\n");
    await gitOk(wt.path, ["add", "."]);
    await gitOk(wt.path, ["commit", "-q", "-m", "work " + id]);
    board.create(pid, CreateTaskSchema.parse({ id, title: "Задача " + id, scope: [`${id}.txt`], strict_tests: true, ...extra }));
    board.take(pid, id, "dev-1");
    await board.done(pid, id, { force: true, review: false, guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: true, output: "" }) } });
  };
  const mergeN = async (from: number, to: number) => {
    for (let i = from; i <= to; i++) {
      await makeDone(`SPR-1-X-M${i}`);
      const r = await queue.mergeOne(pid, `SPR-1-X-M${i}`);
      assert.equal(r.result, "merged", r.message);
    }
  };
  return { repo, db, pid, board, queue, full, makeDone, mergeN };
}

const ok: CheckResult = { ok: true, skipped: false, output: "" };

test("слияние дерева, проверенного при done, не запускает проверку", async (t) => {
  const s = await setup(t);
  await s.makeDone("SPR-1-X-SAME", { check: "false" });
  rememberCheckedTree(s.db, s.pid, await treeOf(taskWorktree(s.repo, "SPR-1-X-SAME")));
  const r = await s.queue.mergeOne(s.pid, "SPR-1-X-SAME");
  assert.equal(r.result, "merged", r.message);
});

test("дерево не проверено — проверка слияния идёт (и валит слияние)", async (t) => {
  const s = await setup(t);
  await s.makeDone("SPR-1-X-OTHER", { check: "false" });
  const r = await s.queue.mergeOne(s.pid, "SPR-1-X-OTHER");
  assert.equal(r.result, "bounced");
});

test("слияние запоминает проверенное дерево: повторное слияние такого же дерева идёт без прогона", async (t) => {
  const s = await setup(t);
  const marker = path.join(path.dirname(s.repo), "ran.txt");
  await s.makeDone("SPR-1-X-FIRST", { check: `echo x >> ${marker}` });
  assert.equal((await s.queue.mergeOne(s.pid, "SPR-1-X-FIRST")).result, "merged");
  assert.equal(fs.readFileSync(marker, "utf8"), "x\n");
  assert.match(getSetting(s.db, `checked_trees:${s.pid}`) ?? "", /^\["[0-9a-f]{40,}"\]$/);
});

test("full_check_every: по умолчанию 20, 0 выключает, пустое/отрицательное/мусор — по умолчанию", async (t) => {
  const s = await setup(t);
  assert.equal(getFullCheckEvery(s.db), DEFAULT_FULL_CHECK_EVERY);
  assert.equal(DEFAULT_FULL_CHECK_EVERY, 20);
  setSetting(s.db, "full_check_every", "5");
  assert.equal(getFullCheckEvery(s.db), 5);
  setSetting(s.db, "full_check_every", "1");
  assert.equal(getFullCheckEvery(s.db), 1);
  setSetting(s.db, "full_check_every", "0");
  assert.equal(getFullCheckEvery(s.db), 0);
  setSetting(s.db, "full_check_every", " 0 ");
  assert.equal(getFullCheckEvery(s.db), 0);
  for (const bad of ["", "   ", "-1", "-0", "2.5", "abc", "Infinity"]) {
    setSetting(s.db, "full_check_every", bad);
    assert.equal(getFullCheckEvery(s.db), DEFAULT_FULL_CHECK_EVERY, `«${bad}»`);
  }
});

test("full_check_every = 0 выключает фоновый полный прогон и не заводит задачу на починку", async (t) => {
  const s = await setup(t, async () => ({ ok: false, skipped: false, output: "сбой", failed: ["тест А"] }));
  setSetting(s.db, "full_check_every", "0");

  await s.mergeN(1, 3);
  await s.queue.idle();
  assert.equal(s.full.runs, 0);
  assert.equal(listTasks(s.db, s.pid).filter((x) => x.title.startsWith("Починить")).length, 0);
  const st1 = JSON.parse(getSetting(s.db, `full_check:${s.pid}`)!) as { count: number; since: string[] };
  assert.equal(st1.count, 3);

  // переходим через порог по умолчанию (20): если бы 0 откатился к 20, прогон бы запустился и завёл задачу
  setSetting(s.db, `full_check:${s.pid}`, JSON.stringify({ count: DEFAULT_FULL_CHECK_EVERY - 1, since: st1.since }));
  await s.mergeN(4, 5);
  await s.queue.idle();
  assert.equal(s.full.runs, 0);
  assert.equal(listTasks(s.db, s.pid).filter((x) => x.title.startsWith("Починить")).length, 0);
  const st2 = JSON.parse(getSetting(s.db, `full_check:${s.pid}`)!) as { count: number; since: string[] };
  assert.equal(st2.count, DEFAULT_FULL_CHECK_EVERY + 1);
});

test("полный прогон — на каждом N-м слиянии и не блокирует слияния", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const s = await setup(t, async () => {
    await gate;
    return ok;
  });
  setSetting(s.db, "full_check_every", "3");
  await s.mergeN(1, 2);
  assert.equal(s.full.runs, 0);
  await s.mergeN(3, 3);
  assert.equal(s.full.runs, 1);
  // полный прогон ещё идёт (ждёт gate), а слияния продолжаются
  await s.mergeN(4, 5);
  assert.equal(getTask(s.db, s.pid, "SPR-1-X-M5")!.status, "done");
  assert.ok(getTask(s.db, s.pid, "SPR-1-X-M5")!.merged);
  assert.equal(s.full.runs, 1);
  release();
  await s.queue.idle();
  await s.mergeN(6, 6);
  assert.equal(s.full.runs, 2);
  await s.queue.idle();
});

test("зелёный полный прогон сбрасывает список слияний и не заводит задач", async (t) => {
  const s = await setup(t, async () => ok);
  setSetting(s.db, "full_check_every", "2");
  await s.mergeN(1, 2);
  await s.queue.idle();
  assert.equal(listTasks(s.db, s.pid).filter((x) => x.title.startsWith("Починить")).length, 0);
  const st = JSON.parse(getSetting(s.db, `full_check:${s.pid}`)!) as { count: number; since: string[] };
  assert.equal(st.count, 2);
  assert.deepEqual(st.since, []);
});

test("сбой полного прогона заводит одну задачу с выводом; повтор дописывает заметку; другой набор — новая задача", async (t) => {
  let n = 0;
  const results: CheckResult[] = [
    { ok: false, skipped: false, output: "конец вывода A", failed: ["тест А", "тест Б"] },
    { ok: false, skipped: false, output: "конец вывода A", failed: ["тест Б", "тест А"] },
    { ok: false, skipped: false, output: "конец вывода B", failed: ["тест В"] },
  ];
  const s = await setup(t, async () => results[n++]!);
  setSetting(s.db, "full_check_every", "2");
  const fixes = () => listTasks(s.db, s.pid).filter((x) => x.title === "Починить: полный прогон упал");

  await s.mergeN(1, 2);
  await s.queue.idle();
  assert.equal(fixes().length, 1);
  const fix = fixes()[0]!;
  assert.equal(fix.priority, "P1");
  // пауза с вопросом — пункт «Ждёт меня»
  assert.equal(fix.status, "hold");
  assert.match(fix.id, /^SPR-1-SERVER-FULL_CHECK_FIX_\d+$/);
  const body = String(s.db.prepare("SELECT body FROM tasks WHERE project_id = ? AND id = ?").get(s.pid, fix.id)!.body);
  assert.match(body, /^## Цель/);
  assert.match(body, /- тест А/);
  assert.match(body, /конец вывода A/);
  assert.match(body, /SPR-1-X-M1/);
  assert.match(body, /SPR-1-X-M2/);

  // повтор с тем же списком тестов — заметка в ту же задачу, новой нет
  await s.mergeN(3, 4);
  await s.queue.idle();
  assert.equal(fixes().length, 1);
  const notes = listEvents(s.db, s.pid, fix.id).filter((e) => e.text.startsWith("полный прогон на main упал снова"));
  assert.equal(notes.length, 1);
  assert.match(notes[0]!.text, /тест А; тест Б|тест Б; тест А/);
  assert.match(notes[0]!.text, /SPR-1-X-M1.*SPR-1-X-M4/);

  // другой набор упавших — новая задача
  await s.mergeN(5, 6);
  await s.queue.idle();
  assert.equal(fixes().length, 2);
});

test("failureSignature: порядок тестов не важен; без имён — по хвосту вывода", () => {
  assert.equal(failureSignature(["б", "а"], ""), failureSignature(["а", "б"], "x"));
  assert.notEqual(failureSignature([], "one\ntwo"), failureSignature([], "one\nthree"));
});
