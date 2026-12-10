import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { upsertRunDoc } from "../src/db/run-search.ts";
import { BOARD_SCRIPT, boardCommand } from "../src/engines/board-server.ts";
import type { EngineJob, EngineRole, EngineSession } from "../src/engines/types.ts";
import { createSession } from "../src/runner/session.ts";

const T0 = "2026-12-10 10:00";

function fake(calls: string[]): EngineSession {
  const ok = (w: string) => {
    calls.push(w);
    return Promise.resolve({ ok: true, message: w });
  };
  return {
    note: (t) => ok(`note ${t}`),
    hold: (r) => ok(`hold ${r}`),
    done: () => ok("done"),
    approve: () => ok("approve"),
    reject: (t) => ok(`reject ${t}`),
    search: (q, l) => ok(`search ${q} ${l ?? "-"}`),
  };
}

function job(role: EngineRole, session: EngineSession, extra: Partial<EngineJob> = {}): EngineJob {
  return {
    role,
    agent: "a1",
    taskId: "T-1",
    taskFile: "/tmp/sheberhana-test-tasks/T-1.md",
    cwd: "/tmp",
    prompt: "p",
    maxTurns: 5,
    mainBranch: "main",
    allowedCommands: [],
    session,
    signal: new AbortController().signal,
    ...extra,
  };
}

const form = (o: Record<string, string>) => new URLSearchParams(o);

test("search: доступна worker и reviewer, lead — отказ", async () => {
  for (const role of ["worker", "reviewer"] as const) {
    const calls: string[] = [];
    const r = await boardCommand(job(role, fake(calls)), form({ cmd: "search", text: "кэш" }));
    assert.equal(r.ok, true, role);
    assert.deepEqual(calls, ["search кэш -"]);
  }
  const calls: string[] = [];
  const lead = await boardCommand(job("lead", fake(calls)), form({ cmd: "search", text: "кэш" }));
  assert.equal(lead.ok, false);
  assert.deepEqual(calls, []);
});

test("search: пустой запрос и плохой limit — отказ без вызова сессии; limit передаётся числом", async () => {
  const calls: string[] = [];
  const empty = await boardCommand(job("worker", fake(calls)), form({ cmd: "search", text: "  " }));
  assert.equal(empty.ok, false);
  assert.match(empty.message, /нужен запрос/);
  const bad = await boardCommand(job("worker", fake(calls)), form({ cmd: "search", text: "x", limit: "abc" }));
  assert.equal(bad.message, "search: --limit — целое число");
  assert.deepEqual(calls, []);
  await boardCommand(job("worker", fake(calls)), form({ cmd: "search", text: "x", limit: "3" }));
  assert.deepEqual(calls, ["search x 3"]);
});

test("search: чужой id — отказ; линза (readOnly) получает отказ", async () => {
  const calls: string[] = [];
  const other = await boardCommand(job("worker", fake(calls)), form({ cmd: "search", id: "T-9", text: "x" }));
  assert.equal(other.message, "можно только свою задачу T-1");
  const lens = await boardCommand(job("reviewer", fake(calls), { readOnly: true }), form({ cmd: "search", text: "x" }));
  assert.equal(lens.ok, false);
  assert.match(lens.message, /линза только читает/);
  const none = await boardCommand(job("worker", { ...fake(calls), search: undefined }), form({ cmd: "search", text: "x" }));
  assert.equal(none.message, "search: команда недоступна в этой сессии");
  assert.deepEqual(calls, []);
});

function world() {
  const db = openDb(":memory:");
  const mk = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/sheber-search-${name}`, check: "true" }), T0);
  const p1 = mk("one");
  const p2 = mk("two");
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  const id = "SPR-1-SERVER-X";
  board.create(p1.id, CreateTaskSchema.parse({ id, title: "x", scope: ["a.ts"], body: "## Цель\nx\n" }));
  const doc = (projectId: number, ref: string, title: string, files: string[]) =>
    upsertRunDoc(db, { projectId, kind: "task", ref, taskId: ref, title, status: "done", files, body: `${title} кэширование`, outcome: "сделано\nкэш", at: `${T0}:00`, sourceMtime: 1 });
  const session = () =>
    createSession({ db, board, projectId: p1.id, taskId: id, agent: "a1", taskFile: "/tmp/x.md", worktree: "/tmp" } as never);
  return { db, p1, p2, doc, session };
}

test("session.search: пустой индекс, ничего не найдено, найденное, чужой проект, предел 10 строк", async () => {
  const w = world();
  const s = w.session();
  const empty = await s.search!("кэш");
  assert.deepEqual(empty, { ok: true, message: "индекс прошлых запусков пока пуст — искать нечего" });

  w.doc(w.p2.id, "OTHER-1", "Чужое кэширование", ["z.ts"]);
  w.doc(w.p1.id, "SPR-5-SERVER-CACHE", "Кэш ответов", ["a.ts", "b.ts"]);
  const miss = await s.search!("несуществующее");
  assert.equal(miss.ok, true);
  assert.match(miss.message, /ничего не найдено/);

  const hit = await s.search!("кэш");
  assert.equal(hit.ok, true);
  const lines = hit.message.split("\n");
  assert.equal(lines.length, 1);
  assert.equal(lines[0], "SPR-5-SERVER-CACHE · done · Кэш ответов · a.ts, b.ts · сделано кэш");
  assert.ok(!hit.message.includes("OTHER-1"), "чужой проект не виден");

  for (let i = 0; i < 15; i++) w.doc(w.p1.id, `SPR-9${i}-X`, `Кэш номер ${i}`, []);
  const many = await s.search!("кэш", 50);
  assert.equal(many.message.split("\n").length, 10);
  const two = await s.search!("кэш", 2);
  assert.equal(two.message.split("\n").length, 2);
  const blank = await s.search!("  ");
  assert.equal(blank.ok, false);
});

test("sheber search: пустой запрос и плохой --limit отказывают до обращения к сети", () => {
  const run = (...args: string[]) =>
    spawnSync("bash", [BOARD_SCRIPT.pathname, ...args], {
      encoding: "utf8",
      env: { ...process.env, SHEBER_BOARD_URL: "http://127.0.0.1:1/", SHEBER_BOARD_TOKEN: "t" },
    });
  const a = run("search", "  ");
  assert.equal(a.status, 2);
  assert.match(a.stderr, /нужен запрос/);
  const b = run("search");
  assert.equal(b.status, 2);
  const c = run("search", "x", "--limit", "abc");
  assert.equal(c.status, 2);
  assert.match(c.stderr, /целое число/);
  const d = run("search", "x", "--bogus");
  assert.equal(d.status, 2);
  assert.match(d.stderr, /неизвестный флаг/);
});

test("подсказка о sheber search есть у всех трёх движков", async () => {
  const { claudeBoardHelp } = await import("../src/engines/claude.ts");
  const { codexBoardHelp } = await import("../src/engines/codex.ts");
  const { agyBoardHelp } = await import("../src/engines/antigravity.ts");
  const j = job("worker", fake([]));
  for (const help of [claudeBoardHelp, codexBoardHelp, agyBoardHelp]) {
    const text = help(j);
    assert.match(text, /discover, search\)/);
    assert.match(text, /search "слова из задачи"/);
  }
});
