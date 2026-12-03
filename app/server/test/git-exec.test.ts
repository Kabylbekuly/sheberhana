import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sh } from "../src/git/exec.ts";

function tmp(t: { after: (fn: () => void) => void }): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-exec-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Процесс погашен: ждём до 10 с, пока система его уберёт. */
async function waitGone(pid: number, timeoutMs = 10_000): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) throw new RangeError(`invalid pid: ${pid}`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}

/** Ждём до 10 с, пока файл появится и в него полностью запишется положительный PID. */
async function waitPidFile(file: string, timeoutMs = 10_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = fs.readFileSync(file, "utf8");
      const match = /^\s*(\d+)\r?\n/.exec(text);
      if (match) {
        const pid = Number(match[1]);
        if (pid > 0) return pid;
      }
    } catch {
      /* файла ещё нет */
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`PID не записан в ${file} за ${timeoutMs} мс`);
}

const HANG = "sleep 600 & echo $! > g.pid; echo начал; wait";

test("без предела и отмены — как раньше: код, вывод", async (t) => {
  const dir = tmp(t);
  const ok = await sh(dir, "echo hi; echo err >&2");
  assert.deepEqual(ok, { code: 0, stdout: "hi\n", stderr: "err\n" });
  const bad = await sh(dir, "exit 4");
  assert.equal(bad.code, 4);
  assert.equal(bad.timedOut, undefined);
});

test("с пределом команда, уложившаяся вовремя, возвращает свой код", async (t) => {
  const dir = tmp(t);
  const r = await sh(dir, "echo hi; exit 2", { timeoutMs: 5000 });
  assert.equal(r.code, 2);
  assert.equal(r.stdout, "hi\n");
  assert.equal(r.timedOut, undefined);
  assert.equal(r.aborted, undefined);
});

test("предел гасит всё дерево процессов, включая внука", async (t) => {
  const dir = tmp(t);
  const t0 = Date.now();
  const r = await sh(dir, HANG, { timeoutMs: 500 });
  assert.ok(Date.now() - t0 < 10_000, "уложились в секунды");
  assert.equal(r.timedOut, true);
  assert.notEqual(r.code, 0);
  assert.match(r.stdout, /начал/);
  const pid = Number(fs.readFileSync(path.join(dir, "g.pid"), "utf8").trim());
  assert.ok(pid > 0);
  assert.ok(await waitGone(pid), "внук sleep погашен");
});

test("отмена гасит всё дерево процессов", async (t) => {
  const dir = tmp(t);
  const ac = new AbortController();
  t.after(() => ac.abort());
  const p = sh(dir, HANG, { signal: ac.signal });
  const pid = await waitPidFile(path.join(dir, "g.pid"));
  const t0 = Date.now();
  ac.abort();
  const r = await p;
  assert.ok(Date.now() - t0 < 10_000);
  assert.equal(r.aborted, true);
  assert.equal(r.timedOut, undefined);
  assert.ok(pid > 0);
  assert.ok(await waitGone(pid), "внук sleep погашен");
});

test("уже отменённый signal — команда сразу погашена", async (t) => {
  const dir = tmp(t);
  const ac = new AbortController();
  ac.abort();
  const t0 = Date.now();
  const r = await sh(dir, "sleep 600", { signal: ac.signal });
  assert.ok(Date.now() - t0 < 10_000);
  assert.equal(r.aborted, true);
});

test("SIGTERM не помог — добивает SIGKILL", async (t) => {
  const dir = tmp(t);
  const t0 = Date.now();
  const r = await sh(dir, "trap '' TERM; sleep 600 & echo $! > g.pid; while :; do sleep 0.1; done", { timeoutMs: 500 });
  assert.ok(Date.now() - t0 < 15_000);
  assert.equal(r.timedOut, true);
  const pid = Number(fs.readFileSync(path.join(dir, "g.pid"), "utf8").trim());
  assert.ok(pid > 0);
  assert.ok(await waitGone(pid), "внук sleep погашен");
});
