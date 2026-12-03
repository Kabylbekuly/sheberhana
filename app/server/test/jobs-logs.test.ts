import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pruneRunLogs, rotateServerLog, start } from "../src/jobs/logs.ts";

function tmp(t: { after: (f: () => void) => void }): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-logs-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

test("rotateServerLog: меньше предела — не трогает", (t) => {
  const f = path.join(tmp(t), "server.log");
  fs.writeFileSync(f, "abc");
  assert.equal(rotateServerLog(f, 3), false);
  assert.equal(fs.readFileSync(f, "utf8"), "abc");
  assert.equal(fs.existsSync(`${f}.1`), false);
  assert.equal(rotateServerLog(path.join(path.dirname(f), "нет.log"), 3), false);
});

test("rotateServerLog: две копии, .1 → .2, исходный обрезан", (t) => {
  const f = path.join(tmp(t), "server.log");
  fs.writeFileSync(f, "первый");
  assert.equal(rotateServerLog(f, 3), true);
  assert.equal(fs.readFileSync(`${f}.1`, "utf8"), "первый");
  assert.equal(fs.statSync(f).size, 0);
  fs.writeFileSync(f, "второй");
  rotateServerLog(f, 3);
  fs.writeFileSync(f, "третий");
  rotateServerLog(f, 3);
  assert.equal(fs.readFileSync(`${f}.1`, "utf8"), "третий");
  assert.equal(fs.readFileSync(`${f}.2`, "utf8"), "второй");
  assert.equal(fs.existsSync(`${f}.3`), false);
});

test("rotateServerLog: дочерний процесс с O_APPEND продолжает с начала, без нулей", async (t) => {
  const dir = tmp(t);
  const f = path.join(dir, "server.log");
  fs.writeFileSync(f, "x".repeat(100));
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const fs=require("fs");const fd=fs.openSync(process.argv[1],"a");
       process.stdin.on("data",d=>{fs.writeSync(fd,d.toString().trim()+"\\n");process.stdout.write("ok\\n");});`,
      f,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  t.after(() => child.kill());
  const ack = () => new Promise<void>((res) => child.stdout.once("data", () => res()));
  let p = ack();
  child.stdin.write("до\n");
  await p;
  assert.equal(rotateServerLog(f, 10), true);
  p = ack();
  child.stdin.write("после\n");
  await p;
  const text = fs.readFileSync(f, "utf8");
  assert.equal(text, "после\n");
  assert.ok(!text.includes("\0"));
  assert.ok(fs.readFileSync(`${f}.1`, "utf8").endsWith("до\n"));
});

function mk(dir: string, name: string, size: number, ageDays: number, now: number): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "z".repeat(size));
  const when = new Date(now - ageDays * 86400000);
  fs.utimesSync(file, when, when);
  return file;
}

test("pruneRunLogs: старше 30 дней удаляются, прочие файлы и свежие остаются", (t) => {
  const dir = tmp(t);
  const now = Date.now();
  const old = mk(dir, "run-1.log", 5, 31, now);
  const fresh = mk(dir, "run-2.log", 5, 29, now);
  const other = mk(dir, "notes.txt", 5, 100, now);
  assert.equal(pruneRunLogs(dir, now), 1);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(fs.existsSync(other), true);
  assert.equal(pruneRunLogs(path.join(dir, "нет"), now), 0);
});

test("pruneRunLogs: сверх предела размера удаляются самые старые, пока не уложится", (t) => {
  const dir = tmp(t);
  const now = Date.now();
  const a = mk(dir, "run-10.log", 40, 3, now);
  const b = mk(dir, "run-11.log", 40, 1, now);
  const c = mk(dir, "run-12.log", 40, 2, now);
  // 120 > 100: уходит самый старый (a); 80 ≤ 100 — остальные целы
  assert.equal(pruneRunLogs(dir, now, 30 * 86400000, 100), 1);
  assert.equal(fs.existsSync(a), false);
  assert.equal(fs.existsSync(b), true);
  assert.equal(fs.existsSync(c), true);
  // предел 50: уходит c (старее b)
  assert.equal(pruneRunLogs(dir, now, 30 * 86400000, 50), 1);
  assert.equal(fs.existsSync(c), false);
  assert.equal(fs.existsSync(b), true);
});

test("start: сразу обрезает лог, чистит логи, останавливается", (t) => {
  const home = tmp(t);
  fs.mkdirSync(path.join(home, "logs"));
  const now = Date.now();
  const old = mk(path.join(home, "logs"), "run-1.log", 1, 40, now);
  fs.writeFileSync(path.join(home, "server.log"), "ok");
  const errors: string[] = [];
  const h = start({ db: null as never, home, logError: (m) => errors.push(m) });
  h.stop();
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.readFileSync(path.join(home, "server.log"), "utf8"), "ok");
  assert.deepEqual(errors, []);
});
