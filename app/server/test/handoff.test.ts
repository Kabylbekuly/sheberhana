import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { finishRun, insertRun } from "../src/db/runs.ts";
import { digestRunLog, handoffBlock } from "../src/runner/handoff.ts";

// Передача задачи другому движку: выжимка журнала прошлого запуска в задание следующего.

const LOG = [
  "2026-12-10 00:32:20 start worker dev-1 · SPR-1-A-X · codex gpt-6-astra",
  "2026-12-10 00:32:25 text Прочитаю файл задачи.",
  "2026-12-10 00:32:25 step Read: /wt/.tasks/SPR-1-A-X.md",
  "2026-12-10 00:32:29 step Bash: git status",
  "2026-12-10 00:32:30 step Edit: /wt/app/src/a.ts",
  "2026-12-10 00:32:31 step Write: /wt/app/src/b.ts",
  "2026-12-10 00:32:32 step Edit: /wt/app/src/a.ts",
  "2026-12-10 00:32:33 text Правка готова,\\nосталось прогнать тесты.",
  "2026-12-10 00:32:34 step Bash: npm test",
  "2026-12-10 00:32:40 end error, код 1: spend cap reached · codex · 1 тыс. токенов",
  "мусорная строка",
].join("\n");

test("digestRunLog: тексты, файлы без повторов, команды Bash, конец запуска; \\n — пробелом", () => {
  const d = digestRunLog(LOG);
  assert.deepEqual(d.texts, ["Прочитаю файл задачи.", "Правка готова, осталось прогнать тесты."]);
  assert.deepEqual(d.files, ["/wt/app/src/a.ts", "/wt/app/src/b.ts"]);
  assert.deepEqual(d.commands, ["git status", "npm test"]);
  assert.match(d.end, /^error, код 1: spend cap reached/);
  assert.deepEqual(digestRunLog(""), { texts: [], files: [], commands: [], end: "" });
});

test("handoffBlock: прошлый запуск на другом движке — выжимка; на том же движке или без запусков — пусто", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "alpha", path: root, check: "true" }), "2026-12-10 00:00").id;
  createBoard({ db, bus: new EventBus() }).create(pid, CreateTaskSchema.parse({ id: "SPR-1-A-X", title: "X", scope: ["app/src/a.ts"] }));

  assert.equal(handoffBlock(db, pid, "SPR-1-A-X", "qwen", root), "");

  const run = insertRun(db, { project_id: pid, task_id: "SPR-1-A-X", agent: "dev-1", role: "worker", engine: "codex", model: "gpt-6-astra", started: "2026-12-10 00:32:20" });
  // идущий запуск не считается
  assert.equal(handoffBlock(db, pid, "SPR-1-A-X", "qwen", root), "");
  finishRun(db, run.id, { finished: "2026-12-10 00:32:40", status: "error", exit_code: 1, seconds: 20 });
  fs.writeFileSync(path.join(root, `run-${run.id}.log`), LOG);

  const block = handoffBlock(db, pid, "SPR-1-A-X", "qwen", root);
  assert.match(block, /начинал другой движок \(codex gpt-6-astra, запуск №\d+, 2026-12-10 00:32\)/);
  assert.match(block, /git status и git log/);
  assert.match(block, /- Правка готова, осталось прогнать тесты\./);
  assert.match(block, /Файлы, которые он менял: \/wt\/app\/src\/a\.ts, \/wt\/app\/src\/b\.ts/);
  assert.match(block, /- npm test/);
  assert.match(block, /Чем кончился его запуск: error, код 1: spend cap reached/);
  assert.ok(block.length <= 3000);

  // тот же движок — сессия продолжается своим путём, выжимка не нужна
  assert.equal(handoffBlock(db, pid, "SPR-1-A-X", "codex", root), "");
  // журнала нет — только шапка
  const noLog = handoffBlock(db, pid, "SPR-1-A-X", "qwen", path.join(root, "nope"));
  assert.match(noLog, /не закончил/);
  assert.doesNotMatch(noLog, /Файлы/);
});
