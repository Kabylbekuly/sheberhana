import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, updateTask } from "../src/db/tasks.ts";
import { getRun, insertRun, setRunPid } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { createClaudeAdapter } from "../src/engines/claude.ts";
import type { EngineJob } from "../src/engines/types.ts";
import { recoverAfterRestart } from "../src/runner/restart.ts";

// Движок сообщает pid группы процесса сразу после запуска: по нему после падения сервиса снимаем сироту.

const ok = async () => ({ ok: true, message: "" });
const session = { note: ok, hold: ok, done: ok, approve: ok, reject: ok };

// Под песочницей codex (workspace-write) порождать процессы и звать ps нельзя — spawn EPERM. Проверку done сервис
// запускает в своей песочнице Seatbelt (runner/check.ts): там не запускается setuid ps — пропуск по фактической пробе
// и только в нашей песочнице (маркер SHEBERHANA_SANDBOXED=1): EPERM от ps вне её тест не прячет. Прогон — npm test вне песочницы.
function sandboxSkip(env: NodeJS.ProcessEnv, ps: () => { error?: Error }): string | false {
  if (env.CODEX_SANDBOX) return "под песочницей codex порождать процессы нельзя (spawn EPERM)";
  // без маркера ps не зовём: EPERM вне нашей песочницы — поломка, а не повод пропустить
  if (env.SHEBERHANA_SANDBOXED !== "1") return false;
  return (ps().error as NodeJS.ErrnoException | undefined)?.code === "EPERM" ? "ps не запускается (проверка в песочнице, spawn EPERM)" : false;
}
const SANDBOX_SKIP = sandboxSkip(process.env, () => spawnSync("ps", ["-o", "command=", "-p", String(process.pid)]));

test("SANDBOX_SKIP: пропуск только при CODEX_SANDBOX или маркере SHEBERHANA_SANDBOXED=1 вместе с EPERM от ps", () => {
  const eperm = Object.assign(new Error("spawn ps EPERM"), { code: "EPERM" });
  const enoent = Object.assign(new Error("spawn ps ENOENT"), { code: "ENOENT" });
  let calls = 0;
  const ps = (error?: Error) => () => {
    calls++;
    return error ? { error } : {};
  };
  assert.equal(sandboxSkip({ SHEBERHANA_SANDBOXED: "1" }, ps(eperm)), "ps не запускается (проверка в песочнице, spawn EPERM)");
  assert.equal(calls, 1);
  // ps работает или падает иначе — тесты идут
  assert.equal(sandboxSkip({ SHEBERHANA_SANDBOXED: "1" }, ps()), false);
  assert.equal(sandboxSkip({ SHEBERHANA_SANDBOXED: "1" }, ps(enoent)), false);
  // без маркера (или не "1") EPERM тест не прячет, ps даже не зовётся
  calls = 0;
  assert.equal(sandboxSkip({}, ps(eperm)), false);
  assert.equal(sandboxSkip({ SHEBERHANA_SANDBOXED: "yes" }, ps(eperm)), false);
  assert.equal(calls, 0);
  assert.equal(sandboxSkip({ CODEX_SANDBOX: "seatbelt" }, ps()), "под песочницей codex порождать процессы нельзя (spawn EPERM)");
});

test("claude: onStart получает pid ведущего процесса группы; группа жива до отмены", { skip: SANDBOX_SKIP }, async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-restart-engine-")));
  const bin = path.join(dir, "fake-claude");
  // заглушка claude: ждёт, аргументы игнорирует
  fs.writeFileSync(bin, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
  const adapter = createClaudeAdapter({ bin, env: { PATH: process.env.PATH ?? "" } });
  const ac = new AbortController();
  let resolvePid!: (pid: number) => void;
  const started = new Promise<number>((r) => (resolvePid = r));
  const job: EngineJob = {
    role: "worker",
    agent: "dev-1",
    taskId: "SPR-26-SERVER-RT9",
    taskFile: path.join(dir, "task", "SPR-26-SERVER-RT9.md"),
    cwd: dir,
    prompt: "тест",
    maxTurns: 1,
    mainBranch: "main",
    allowedCommands: [],
    session,
    signal: ac.signal,
    onStart: (pid) => resolvePid(pid),
  };
  const events: Promise<EngineEvent[]> = (async () => {
    const out: EngineEvent[] = [];
    for await (const e of adapter.run(job)) out.push(e);
    return out;
  })();

  const pid = await started;
  assert.ok(Number.isInteger(pid) && pid > 0);
  // группа с этим pid существует: процесс — её ведущий
  assert.doesNotThrow(() => process.kill(-pid, 0));

  ac.abort();
  const evs = await events;
  const end = evs.at(-1);
  assert.equal(end?.type, "end");
  assert.equal(end && end.type === "end" ? end.error : "", "остановлен");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("настоящие процессы: после падения сервиса группа движка снята, задача в new, запуск прерван", { skip: SANDBOX_SKIP }, async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-restart-real-")));
  // исполняемый файл называется claude: по строке процесса его узнаёт восстановление
  const bin = path.join(dir, "claude");
  fs.writeFileSync(bin, "#!/bin/sh\nsleep 300\n", { mode: 0o755 });
  const child = spawn(bin, [], { detached: true, stdio: "ignore" });
  child.unref();
  const pid = child.pid!;
  assert.doesNotThrow(() => process.kill(-pid, 0));

  const db = openDb(":memory:");
  const p = insertProject(
    db,
    CreateProjectSchema.parse({ name: "probe", path: dir, review: false }),
    "2026-11-27 04:00",
  );
  const board = createBoard({ db, bus: new EventBus() });
  const id = "SPR-26-SERVER-RT9";
  board.create(p.id, CreateTaskSchema.parse({ id, title: id, scope: ["src/x/"] }));
  updateTask(db, p.id, id, { status: "work", owner: "dev-1" });
  const run = insertRun(db, {
    project_id: p.id,
    task_id: id,
    agent: "dev-1",
    role: "worker",
    engine: "claude",
    started: "2026-11-27 04:00:05",
    model_source: "agent",
    model_reason: "тест",
  });
  setRunPid(db, run.id, pid);

  const rep = await recoverAfterRestart({ db, board, waitMs: 2000 });

  assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
  assert.deepEqual(rep.killed, [pid]);
  assert.equal(getRun(db, run.id)!.status, "interrupted");
  assert.equal(getTask(db, p.id, id)!.status, "new");
  const release = getTaskDetail(db, p.id, id)!.events.filter((e) => e.kind === "release").at(-1)!;
  assert.match(release.text, /сервис перезапущен, исполнитель dev-1 пропал/);
  fs.rmSync(dir, { recursive: true, force: true });
});
