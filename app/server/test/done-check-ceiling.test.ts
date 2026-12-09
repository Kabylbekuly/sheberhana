import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { createSession, DONE_CHECK_TIMEOUT_MS, doneCheckTimeoutMs } from "../src/runner/session.ts";

const T0 = "2026-12-09 10:00";
const BODY = "## Цель\nсделать\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nготово\n";

test("потолок проверки при done — 5 минут; undefined — потолок, null — без потолка, число — своё значение", () => {
  assert.equal(DONE_CHECK_TIMEOUT_MS, 300_000);
  assert.equal(doneCheckTimeoutMs({}), DONE_CHECK_TIMEOUT_MS);
  assert.equal(doneCheckTimeoutMs({ doneTimeoutMs: undefined }), DONE_CHECK_TIMEOUT_MS);
  assert.equal(doneCheckTimeoutMs({ doneTimeoutMs: null }), undefined);
  assert.equal(doneCheckTimeoutMs({ doneTimeoutMs: 300 }), 300);
});

function world(t: { after: (fn: () => void) => void }, check: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-done-ceiling-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // рабочая копия задачи — чистый git-репозиторий: done сначала проверяет незакоммиченные изменения
  execFileSync("git", ["init", "-q", root]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: root, check }), T0);
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  const id = "SPR-76-SERVER-CEILING";
  board.create(p.id, CreateTaskSchema.parse({ id, title: "x", scope: ["a.ts"], body: BODY, strict_tests: true }));
  board.take(p.id, id, "dev-1");
  const task = getTask(db, p.id, id)!;
  const session = (extra?: { doneTimeoutMs?: number | null; checkFast?: string }) =>
    createSession({
      db,
      board,
      projectId: p.id,
      taskId: id,
      agent: "dev-1",
      taskFile: path.join(root, "нет.md"),
      worktree: root,
      check: task.check,
      mainBranch: "main",
      review: false,
      ...extra,
    });
  const texts = () => listEvents(db, p.id, id).map((e) => `${e.who} · ${e.text}`);
  return { root, db, p, id, session, texts };
}

test("done: проверка дольше потолка обрывается быстро, отказ и заметка «прервана потолком»", async (t) => {
  const w = world(t, "sleep 5");
  const t0 = Date.now();
  const res = await w.session({ doneTimeoutMs: 300 }).done();
  assert.ok(Date.now() - t0 < 3000, `done ждал ${Date.now() - t0} мс вместо обрыва по потолку`);
  assert.equal(res.ok, false);
  assert.equal(getTask(w.db, w.p.id, w.id)!.status, "work");
  const texts = w.texts();
  assert.ok(texts.some((x) => /^sheber · проверка полная \(check\) не прошла за \d+ с$/.test(x)), texts.join("\n"));
  assert.ok(
    texts.some((x) => /^sheber · проверка полная \(check\) прервана потолком [\d.]+ мин — сузь проверку или раздели задачу; полный набор — CI$/.test(x)),
    texts.join("\n"),
  );
});

test("done с check_fast: потолок действует и на быструю проверку", async (t) => {
  const w = world(t, "true");
  const res = await w.session({ doneTimeoutMs: 300, checkFast: "sleep 5" }).done();
  assert.equal(res.ok, false);
  assert.equal(getTask(w.db, w.p.id, w.id)!.status, "work");
  const texts = w.texts();
  assert.ok(texts.some((x) => /^sheber · проверка быстрая \(check_fast\) не прошла за \d+ с$/.test(x)), texts.join("\n"));
  assert.ok(texts.some((x) => x.includes("проверка быстрая (check_fast) прервана потолком")), texts.join("\n"));
});

test("done с doneTimeoutMs: null — без потолка, короткая проверка проходит", async (t) => {
  const w = world(t, "true");
  const res = await w.session({ doneTimeoutMs: null }).done();
  assert.equal(res.ok, true, res.message);
  assert.equal(getTask(w.db, w.p.id, w.id)!.status, "done");
  const texts = w.texts();
  assert.ok(texts.some((x) => /^sheber · проверка полная \(check\) прошла за \d+ с$/.test(x)), texts.join("\n"));
  assert.ok(!texts.some((x) => x.includes("прервана потолком")), texts.join("\n"));
});

test("done без doneTimeoutMs: короткая проверка проходит с потолком по умолчанию", async (t) => {
  const w = world(t, "true");
  const res = await w.session().done();
  assert.equal(res.ok, true, res.message);
  assert.equal(getTask(w.db, w.p.id, w.id)!.status, "done");
  assert.ok(!w.texts().some((x) => x.includes("прервана потолком")), w.texts().join("\n"));
});
