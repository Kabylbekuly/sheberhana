import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { syncEpicBranch } from "../src/api/tasks.ts";

// done подзадачи эпика: ветка эпика вливается в ветку задачи и check_fast идёт до остальных проверок.

const T0 = "2026-12-11 10:00";

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "npm test" }), T0);
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-A-KID", title: "Задача", scope: ["src/a.ts"], complexity: "normal" }));
  board.take(p.id, "SPR-1-A-KID", "dev");
  const texts = () => listEvents(db, p.id, "SPR-1-A-KID").map((e) => e.text);
  return { db, pid: p.id, board, texts };
}

function guards(sync?: () => Promise<{ ok: boolean; output: string }>) {
  const calls: string[] = [];
  return {
    calls,
    g: {
      isClean: async () => (calls.push("clean"), true),
      committed: async () => (calls.push("committed"), true),
      check: async () => ({ ok: true, skipped: false, output: "" }),
      ...(sync ? { syncEpic: async () => (calls.push("sync"), sync()) } : {}),
    },
  };
}

test("не эпик (guard нет) — done как прежде, без syncEpic", async () => {
  const s = setup();
  const g = guards();
  const res = await s.board.done(s.pid, "SPR-1-A-KID", { review: false, guards: g.g });
  assert.equal(res.task.status, "done");
  assert.deepEqual(g.calls, ["clean", "committed"]);
});

test("эпик, сведение чистое — done проходит, syncEpic до остальных проверок", async () => {
  const s = setup();
  const g = guards(async () => ({ ok: true, output: "" }));
  const res = await s.board.done(s.pid, "SPR-1-A-KID", { review: false, guards: g.g });
  assert.equal(res.task.status, "done");
  assert.deepEqual(g.calls, ["sync", "clean", "committed"]);
});

test("эпик, конфликт или падение check_fast — отказ, задача остаётся в work, запись в журнале", async () => {
  const s = setup();
  const g = guards(async () => ({ ok: false, output: "конфликт слияния с веткой task/SPR-1-EPIC\nCONFLICT (content): src/a.ts" }));
  await assert.rejects(s.board.done(s.pid, "SPR-1-A-KID", { review: false, guards: g.g }), /CONFLICT \(content\): src\/a\.ts/);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-KID")?.status, "work");
  assert.deepEqual(g.calls, ["sync"]);
  assert.ok(s.texts().some((t) => t.startsWith("закрытие отклонено: ветку эпика не удалось свести")));
  // force обходит сведение
  const f = guards(async () => ({ ok: false, output: "x" }));
  const res = await s.board.done(s.pid, "SPR-1-A-KID", { review: false, force: true, guards: f.g });
  assert.equal(res.task.status, "done");
  assert.deepEqual(f.calls, []);
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
}

test("syncEpicBranch на настоящем git: чисто, конфликт с abort, нет ветки эпика", async () => {
  const db = openDb(":memory:");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "epic-sync-"));
  t_cleanup(dir);
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "1\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "g", path: dir, check: "true" }), T0);
  git(dir, "checkout", "-qb", "task/EPIC");
  fs.writeFileSync(path.join(dir, "b.txt"), "epic\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "epic b");
  git(dir, "checkout", "-qb", "task/KID", "main");
  fs.writeFileSync(path.join(dir, "c.txt"), "kid\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "kid c");
  assert.deepEqual(await syncEpicBranch(db, p, dir, "task/NOPE"), { ok: true, output: "" });
  const r = await syncEpicBranch(db, p, dir, "task/EPIC");
  assert.equal(r.ok, true);
  assert.ok(fs.existsSync(path.join(dir, "b.txt")));
  // конфликт: обе ветки правят a.txt по-разному
  git(dir, "checkout", "-q", "task/EPIC");
  fs.writeFileSync(path.join(dir, "a.txt"), "epic\n");
  git(dir, "commit", "-qam", "epic a");
  git(dir, "checkout", "-q", "task/KID");
  fs.writeFileSync(path.join(dir, "a.txt"), "kid\n");
  git(dir, "commit", "-qam", "kid a");
  const bad = await syncEpicBranch(db, p, dir, "task/EPIC");
  assert.equal(bad.ok, false);
  assert.match(bad.output, /конфликт слияния с веткой task\/EPIC/);
  assert.equal(git(dir, "status", "--porcelain").trim(), "");
});

function t_cleanup(dir: string): void {
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}
