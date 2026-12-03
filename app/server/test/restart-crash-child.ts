// Помощник теста «kill -9»: «сервис» запускает процесс движка в его группе, пишет запуск с pid и погибает от SIGKILL.
// Процесс движка переживает сервис (как claude в пробе 27.11.2026). Не тест: файл не попадает в *.test.ts.
import fs from "node:fs";
import { spawn } from "node:child_process";
import { openDb } from "../src/db/index.ts";
import { insertRun, setRunPid } from "../src/db/runs.ts";

const [dbPath, bin, projectId, taskId] = process.argv.slice(2);
const db = openDb(dbPath!);
const child = spawn(bin!, [], { detached: true, stdio: "ignore" });
child.unref();
const run = insertRun(db, {
  project_id: Number(projectId),
  task_id: taskId!,
  agent: "dev-1",
  role: "worker",
  engine: "claude",
  started: "2026-11-27 04:00:05",
  model_source: "agent",
  model_reason: "тест",
});
setRunPid(db, run.id, child.pid!);
// синхронная запись: при SIGKILL буферы stdout не успевают уйти
fs.writeSync(1, `${child.pid}\n`);
process.kill(process.pid, "SIGKILL");
