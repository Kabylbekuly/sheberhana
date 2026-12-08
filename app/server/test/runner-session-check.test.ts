import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { agyBoardHelp } from "../src/engines/antigravity.ts";
import { boardScript, claudeBoardHelp, createClaudeAdapter } from "../src/engines/claude.ts";
import { codexBoardHelp } from "../src/engines/codex.ts";
import type { EngineJob } from "../src/engines/types.ts";
import { createSession, doneCheck } from "../src/runner/session.ts";

const T0 = "2026-11-27 10:00";
const BODY = "## Цель\nсделать\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nготово\n";

test("doneCheck: пустой check_fast — полный check, иначе check_fast с подстановкой {main}", () => {
  assert.deepEqual(doneCheck({ check: "npm test" }), { kind: "full", command: "npm test" });
  assert.deepEqual(doneCheck({ check: "npm test", checkFast: "  " }), { kind: "full", command: "npm test" });
  assert.deepEqual(doneCheck({ check: "npm test", checkFast: "node scripts/check-fast.ts {main}", mainBranch: "trunk" }), {
    kind: "fast",
    command: "node scripts/check-fast.ts trunk",
  });
  assert.deepEqual(doneCheck({ check: "", checkFast: "x {main} {main}" }), { kind: "fast", command: "x main main" });
});

function world(t: { after: (fn: () => void) => void }, checkFast?: string, appendOnly?: string[]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-session-check-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // рабочая копия задачи — чистый git-репозиторий: done сначала проверяет незакоммиченные изменения
  execFileSync("git", ["init", "-q", root]);
  const db = openDb(":memory:");
  const p = insertProject(
    db,
    CreateProjectSchema.parse({
      name: "demo",
      path: root,
      check: "echo full > ran",
      check_fast: checkFast,
      ...(appendOnly ? { append_only: appendOnly } : {}),
    }),
    T0,
  );
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  const id = "SPR-38-SERVER-X";
  board.create(p.id, CreateTaskSchema.parse({ id, title: "x", scope: ["a.ts"], body: BODY, strict_tests: true }));
  board.take(p.id, id, "dev-1");
  const task = getTask(db, p.id, id)!;
  const session = (fast?: string) =>
    createSession({
      db,
      board,
      projectId: p.id,
      taskId: id,
      agent: "dev-1",
      taskFile: path.join(root, "нет.md"),
      worktree: root,
      check: task.check,
      checkFast: fast,
      mainBranch: "main",
      review: false,
    });
  const texts = () => listEvents(db, p.id, id).map((e) => `${e.who} · ${e.text}`);
  const ran = () => fs.readFileSync(path.join(root, "ran"), "utf8").trim();
  return { root, db, p, id, board, session, texts, ran };
}

test("done с check_fast: идёт быстрая проверка, в журнале вид и секунды", async (t) => {
  const w = world(t);
  const res = await w.session("echo fast-{main} > ran").done();
  assert.equal(res.ok, true, res.message);
  assert.equal(w.ran(), "fast-main");
  assert.equal(getTask(w.db, w.p.id, w.id)!.status, "done");
  assert.ok(w.texts().some((x) => /^sheber · проверка быстрая \(check_fast\) прошла за \d+ с$/.test(x)), w.texts().join("\n"));
});

test("done без check_fast: полная проверка, в журнале вид и секунды", async (t) => {
  const w = world(t);
  const res = await w.session("").done();
  assert.equal(res.ok, true, res.message);
  assert.equal(w.ran(), "full");
  assert.ok(w.texts().some((x) => /^sheber · проверка полная \(check\) прошла за \d+ с$/.test(x)));
});

test("check_fast падает — задача не закрыта, в журнале «не прошла»", async (t) => {
  const w = world(t);
  const res = await w.session("exit 3").done();
  assert.equal(res.ok, false);
  assert.equal(getTask(w.db, w.p.id, w.id)!.status, "work");
  assert.ok(w.texts().some((x) => /^sheber · проверка быстрая \(check_fast\) не прошла за \d+ с$/.test(x)));
});

test("check_fast проекта задаётся при создании и читается из базы", (t) => {
  const w = world(t, "node scripts/check-fast.ts {main}");
  assert.equal(w.p.check_fast, "node scripts/check-fast.ts {main}");
  assert.equal(world(t).p.check_fast, "");
});

test("session.expandScope: свободный файл расширяет scope без паузы; занятый в work — отказ; append_only разрешён", async (t) => {
  const w = world(t, undefined, ["app/shared/src/index.ts"]);
  const otherId = "SPR-38-SERVER-OTHER";
  w.board.create(
    w.p.id,
    CreateTaskSchema.parse({ id: otherId, title: "other", scope: ["busy.ts", "app/shared/src/index.ts"], body: BODY }),
  );
  w.board.take(w.p.id, otherId, "dev-2");

  const s = w.session();
  const ok = await s.expandScope!("extra.ts", "нужен экспорт");
  assert.equal(ok.ok, true, ok.message);
  assert.deepEqual(getTask(w.db, w.p.id, w.id)!.scope, ["a.ts", "extra.ts"]);
  assert.equal(getTask(w.db, w.p.id, w.id)!.status, "work");
  assert.ok(w.texts().some((x) => x === "dev-1 · расширен scope: +extra.ts — нужен экспорт"), w.texts().join("\n"));

  // append_only не конфликтует даже с задачей в work
  const appendOk = await s.expandScope!("app/shared/src/index.ts", "дописать экспорт");
  assert.equal(appendOk.ok, true, appendOk.message);
  assert.ok(getTask(w.db, w.p.id, w.id)!.scope.includes("app/shared/src/index.ts"));

  // файл, занятый другой задачей в work — отказ с причиной, scope и статус не меняются
  const denied = await s.expandScope!("busy.ts", "поправить соседа");
  assert.equal(denied.ok, false);
  assert.ok(denied.message.includes(otherId) && denied.message.includes("work"), denied.message);
  assert.ok(!getTask(w.db, w.p.id, w.id)!.scope.includes("busy.ts"));
  assert.equal(getTask(w.db, w.p.id, w.id)!.status, "work");
});

test("session.discover: создаёт связанную задачу в текущем спринте со ссылкой в журнале без остановки текущей", async (t) => {
  const w = world(t);
  const s = w.session();
  const r1 = await s.discover!({
    title: "Исправить проверку токена",
    scope: ["src/auth.ts", "test/auth.test.ts"],
    body: "Пустой токен проходит без 401",
  });
  assert.equal(r1.ok, true, r1.message);
  const idMatch = /SPR-38-SERVER-[A-Z0-9_]+/.exec(r1.message);
  assert.ok(idMatch, r1.message);
  const newId = idMatch[0]!;
  const created = getTaskDetail(w.db, w.p.id, newId)!;
  assert.equal(created.sprint, 38);
  assert.equal(created.status, "new");
  assert.deepEqual(created.scope, ["src/auth.ts", "test/auth.test.ts"]);
  assert.ok(created.body.includes("Пустой токен проходит без 401"));
  assert.ok(created.events.some((e) => e.text === `обнаружена из ${w.id}`), JSON.stringify(created.events));

  // текущая задача продолжает работу и хранит ссылку на найденную
  assert.equal(getTask(w.db, w.p.id, w.id)!.status, "work");
  assert.ok(w.texts().some((x) => x.includes(`обнаружена задача ${newId}`)), w.texts().join("\n"));

  // повторный discover с тем же заголовком получает уникальный ID с суффиксом _2
  const r2 = await s.discover!({ title: "Исправить проверку токена", scope: ["src/auth2.ts"] });
  assert.equal(r2.ok, true, r2.message);
  assert.ok(r2.message.includes(`${newId}_2`), r2.message);
});

test("claude-board.sh + движок: sheber expand-scope и sheber discover работают end-to-end; boardHelp описывает обе команды", async (t) => {
  const w = world(t);
  const busyId = "SPR-38-SERVER-BUSY";
  w.board.create(w.p.id, CreateTaskSchema.parse({ id: busyId, title: "busy", scope: ["locked.ts"], body: BODY }));
  w.board.take(w.p.id, busyId, "dev-2");

  const tasksDir = path.join(w.root, ".tasks");
  fs.mkdirSync(tasksDir, { recursive: true });
  const taskFile = path.join(tasksDir, `${w.id}.md`);
  fs.writeFileSync(taskFile, "# task\n");

  // заглушка движка вызывает настоящий скрипт sheber (claude-board.sh) с новыми командами
  const stub = path.join(w.root, "claude-stub");
  fs.writeFileSync(
    stub,
    `#!/usr/bin/env bash
out1="$("$STUB_SHEBER" expand-scope src/index.ts --reason "добавить экспорт" 2>&1)"; echo "exp_ok rc=$? $out1"
out2="$("$STUB_SHEBER" expand-scope locked.ts --reason "нужно" 2>&1)"; echo "exp_busy rc=$? $out2"
out3="$("$STUB_SHEBER" discover "Починить утечку" --scope src/leak.ts,src/leak.test.ts --body "Нашёл баг в таймере" 2>&1)"; echo "disc rc=$? $out3"
`,
    { mode: 0o755 },
  );

  const ac = new AbortController();
  const job: EngineJob = {
    role: "worker",
    agent: "dev-1",
    taskId: w.id,
    taskFile,
    cwd: w.root,
    prompt: "test",
    maxTurns: 5,
    mainBranch: "main",
    allowedCommands: [],
    session: w.session(),
    signal: ac.signal,
  };

  // проверяем подсказку доски во всех трёх адаптерах
  for (const help of [claudeBoardHelp(job), codexBoardHelp(job), agyBoardHelp(job)]) {
    assert.ok(help.includes("expand-scope <путь> --reason"), help);
    assert.ok(help.includes('discover "<заголовок>" --scope <пути> --body'), help);
  }

  const events: EngineEvent[] = [];
  const adapter = createClaudeAdapter({
    bin: stub,
    env: { ...process.env, STUB_SHEBER: boardScript(job) },
  });
  for await (const e of adapter.run(job)) events.push(e);
  const lines = events.flatMap((e) => (e.type === "text" ? [e.text] : []));

  assert.match(lines[0] ?? "", /^exp_ok rc=0 .*scope расширен \(\+src\/index\.ts\)/);
  assert.match(lines[1] ?? "", new RegExp(`^exp_busy rc=1 .*${busyId}`));
  assert.match(lines[2] ?? "", new RegExp(`^disc rc=0 создана задача SPR-38-SERVER-[A-Z0-9_]+ \\(обнаружена из ${w.id}\\)`));

  assert.deepEqual(getTask(w.db, w.p.id, w.id)!.scope, ["a.ts", "src/index.ts"]);
  assert.equal(getTask(w.db, w.p.id, w.id)!.status, "work");

  // проверка ошибок аргументов скрипта без сети
  const script = new URL("../src/engines/claude-board.sh", import.meta.url).pathname;
  const bad = await new Promise<{ code: number; stderr: string }>((resolve) => {
    execFile(
      "bash",
      [script, "expand-scope", "src/a.ts"],
      { env: { ...process.env, SHEBER_BOARD_URL: "http://127.0.0.1:1/", SHEBER_BOARD_TOKEN: "tok" } },
      (err, _out, stderr) => resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, stderr }),
    );
  });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /--reason/);
});
