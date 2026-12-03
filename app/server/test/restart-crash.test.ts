import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getRun } from "../src/db/runs.ts";
import { getTask, getTaskDetail, updateTask } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { start } from "../src/main.ts";

// Проба из отчёта: kill -9 сервиса при живом процессе движка, подъём, задача сразу в new с причиной.
// Подъём — настоящий start() из main.ts: та же проводка, что у запуска сервиса.

const CHILD = fileURLToPath(new URL("./restart-crash-child.ts", import.meta.url));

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

test("kill -9 сервиса: процесс движка переживает, подъём снимает его и возвращает задачу в new", { skip: SANDBOX_SKIP }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-restart-crash-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // исполняемый файл называется claude: по строке процесса его узнаёт восстановление
  const bin = path.join(dir, "claude");
  fs.writeFileSync(bin, "#!/bin/sh\nsleep 300\n", { mode: 0o755 });
  const dbPath = path.join(dir, "sheberhana.db");

  // «сервис» до падения: проект и задача в work у исполнителя dev-1
  const db = openDb(dbPath);
  const p = insertProject(db, CreateProjectSchema.parse({ name: "probe", path: dir, review: false }), "2026-11-27 04:00");
  const board = createBoard({ db, bus: new EventBus() });
  const id = "SPR-26-SERVER-RT7";
  board.create(p.id, CreateTaskSchema.parse({ id, title: id, scope: ["src/x/"] }));
  updateTask(db, p.id, id, { status: "work", owner: "dev-1" });
  db.close();

  // «сервис» запускает движок и погибает от SIGKILL
  const crashed = spawn(process.execPath, [CHILD, dbPath, bin, String(p.id), id], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  crashed.stdout.setEncoding("utf8");
  crashed.stdout.on("data", (s: string) => (out += s));
  const [, signal] = await once(crashed, "exit");
  assert.equal(signal, "SIGKILL");
  const pid = Number(out.trim());
  assert.ok(pid > 0);

  // процесс движка пережил сервис
  assert.doesNotThrow(() => process.kill(-pid, 0));

  // подъём: настоящий сервис на той же папке данных
  const { app, recovered } = await start({ port: 0, home: dir, logger: false, backup: false });
  t.after(() => app.close());
  assert.deepEqual(recovered.killed, [pid]);
  assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });

  const check = openDb(dbPath);
  try {
    assert.equal(getTask(check, p.id, id)!.status, "new");
    const release = getTaskDetail(check, p.id, id)!.events.filter((e) => e.kind === "release").at(-1)!;
    assert.match(release.text, /сервис перезапущен, исполнитель dev-1 пропал/);
    const run = check.prepare("SELECT id FROM runs ORDER BY id DESC LIMIT 1").get() as { id: number };
    assert.equal(getRun(check, run.id)!.status, "interrupted");
  } finally {
    check.close();
  }
});
