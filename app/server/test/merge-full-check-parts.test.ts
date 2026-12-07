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
import { getTask } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { ensureTaskWorktree } from "../src/git/worktree.ts";
import type { CheckResult } from "../src/runner/check.ts";
import {
  DEFAULT_FULL_CHECK_PARTS,
  FULL_CHECK_COMMAND,
  fullCheckPartCommand,
  getFullCheckParts,
  getFullCheckPauseMs,
  runFullCheckParts,
} from "../src/runner/merge-checked.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";

// Полный прогон по частям (merge-checked.ts): части по одной, пауза между ними, упавшие части собираются вместе.

const OK: CheckResult = { ok: true, skipped: false, output: "" };

test("full_check_parts: по умолчанию 10, от 1 до 50, мусор — по умолчанию", () => {
  const db = openDb(":memory:");
  assert.equal(getFullCheckParts(db), DEFAULT_FULL_CHECK_PARTS);
  assert.equal(DEFAULT_FULL_CHECK_PARTS, 10);
  setSetting(db, "full_check_parts", "4");
  assert.equal(getFullCheckParts(db), 4);
  setSetting(db, "full_check_parts", "1");
  assert.equal(getFullCheckParts(db), 1);
  for (const bad of ["0", "51", "2.5", "abc", "", "-3"]) {
    setSetting(db, "full_check_parts", bad);
    assert.equal(getFullCheckParts(db), 10, `«${bad}»`);
  }
});

test("full_check_pause_min: по умолчанию 10 мин, 0 — без паузы, дробные минуты, мусор — по умолчанию", () => {
  const db = openDb(":memory:");
  assert.equal(getFullCheckPauseMs(db), 10 * 60_000);
  setSetting(db, "full_check_pause_min", "0");
  assert.equal(getFullCheckPauseMs(db), 0);
  setSetting(db, "full_check_pause_min", "2.5");
  assert.equal(getFullCheckPauseMs(db), 150_000);
  setSetting(db, "full_check_pause_min", "240");
  assert.equal(getFullCheckPauseMs(db), 240 * 60_000);
  for (const bad of ["-1", "241", "abc", "", " "]) {
    setSetting(db, "full_check_pause_min", bad);
    assert.equal(getFullCheckPauseMs(db), 10 * 60_000, `«${bad}»`);
  }
});

test("команда части: k/N через npm run test:part; одна часть — прежний полный прогон", () => {
  assert.equal(fullCheckPartCommand(1, 1), FULL_CHECK_COMMAND);
  const cmd = fullCheckPartCommand(3, 10);
  assert.match(cmd, /^test ! -f app\/package\.json \|\| \(cd app && /);
  assert.match(cmd, /npm ci --silent/);
  assert.match(cmd, /&& npm run test:part -- 3\/10\)$/);
  assert.doesNotMatch(cmd, /npm test/);
});

test("части идут по одной с паузой между ними; упавшие собираются, остальные всё равно идут", async () => {
  const log: string[] = [];
  let running = 0;
  const r = await runFullCheckParts({
    parts: 3,
    pauseMs: 5000,
    sleep: async (ms) => {
      log.push(`пауза ${ms}`);
    },
    runPart: async (k) => {
      running += 1;
      assert.equal(running, 1, "части не идут одновременно");
      log.push(`часть ${k}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return k === 2 ? { ok: false, skipped: false, output: "вывод второй", failed: ["тест Б"] } : OK;
    },
  });
  assert.deepEqual(log, ["часть 1", "пауза 5000", "часть 2", "пауза 5000", "часть 3"]);
  assert.equal(r.ok, false);
  assert.equal(r.skipped, false);
  assert.deepEqual(r.failed, ["тест Б"]);
  assert.match(r.output, /^часть 2\/3 \(повторить: cd app && npm run test:part -- 2\/3\):\nвывод второй$/);
});

test("все части зелёные — зелёный; все пропущены — пропущен; пауза 0 — без ожидания; одна часть — вывод как есть", async () => {
  let sleeps = 0;
  const sleep = async () => {
    sleeps += 1;
  };
  assert.deepEqual(await runFullCheckParts({ parts: 4, pauseMs: 0, sleep, runPart: async () => OK }), { ok: true, skipped: false, output: "" });
  assert.equal(sleeps, 0);
  const skipped = await runFullCheckParts({ parts: 2, pauseMs: 1, sleep, runPart: async () => ({ ok: true, skipped: true, output: "" }) });
  assert.equal(skipped.skipped, true);
  assert.equal(sleeps, 1);
  const one = await runFullCheckParts({ parts: 1, pauseMs: 1, sleep, runPart: async () => ({ ok: false, skipped: false, output: "как есть" }) });
  assert.equal(one.output, "как есть");
  assert.equal(one.failed, undefined);
  assert.equal(sleeps, 1);
});

test("очередь слияния: полный прогон по частям на копии основной ветки — зелёный, список слияний сброшен", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-full-parts-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(path.join(repo, "app", "scripts"), { recursive: true });
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  // есть test-part.ts — прогон делится на части; app/package.json нет — каждая часть ничего не гоняет и зелёная
  fs.writeFileSync(path.join(repo, "app", "scripts", "test-part.ts"), "// части\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo }), "2026-12-05 10:00").id;
  const board = createBoard({ db, bus: new EventBus(), now: () => "2026-12-05 10:00" });
  setSetting(db, "full_check_every", "1");
  setSetting(db, "full_check_parts", "3");
  setSetting(db, "full_check_pause_min", "0");
  const queue = createMergeQueue({ db, board });

  const id = "SPR-1-X-ONE";
  const wt = await ensureTaskWorktree(repo, id);
  fs.writeFileSync(path.join(wt.path, "one.txt"), "one\n");
  await gitOk(wt.path, ["add", "."]);
  await gitOk(wt.path, ["commit", "-q", "-m", id]);
  board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: ["one.txt"] }));
  board.take(pid, id, "dev-1");
  await board.done(pid, id, { force: true, review: false, guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: true, output: "" }) } });
  const r = await queue.mergeOne(pid, id);
  assert.equal(r.result, "merged", r.message);
  await queue.idle();

  assert.ok(getTask(db, pid, id)!.merged);
  const st = JSON.parse(getSetting(db, `full_check:${pid}`)!) as { count: number; since: string[]; failure?: unknown };
  assert.equal(st.count, 1);
  assert.deepEqual(st.since, []);
  assert.equal(st.failure, undefined);
});
