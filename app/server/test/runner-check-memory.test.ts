import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listRegistrations, resetMemoryRuntime } from "../src/memory/runtime.ts";
import { runCheck } from "../src/runner/check.ts";

beforeEach(() => resetMemoryRuntime());

function setup(t: { after: (f: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-check-mem-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const exec = path.join(root, "fake-sandbox-exec");
  fs.writeFileSync(exec, `#!/bin/sh\nshift 2\nexec "$@"\n`, { mode: 0o755 });
  const base = { home: path.join(root, "h"), sandboxExec: exec, sandboxInside: false, allowUnsandboxed: false, sandboxMode: "legacy" as const };
  return { root, base };
}

const until = async (cond: () => boolean) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > 10000) throw new Error("условие не наступило");
    await new Promise((r) => setTimeout(r, 5));
  }
};

test("идущая проверка зарегистрирована как check с владельцем без cwd и команды; после выхода — пусто", async (t) => {
  const { root, base } = setup(t);
  const p = runCheck(root, "touch started; while [ ! -f go ]; do sleep 0.02; done", {
    ...base,
    owner: { project_id: 7, task_id: "SPR-1-X", runner: "auto-1", run_id: 3 },
  });
  await until(() => listRegistrations().length === 1);
  const [reg] = listRegistrations();
  assert.equal(reg!.owner.kind, "check");
  assert.equal(reg!.owner.project_id, 7);
  assert.equal(reg!.owner.task_id, "SPR-1-X");
  assert.equal(reg!.owner.runner, "auto-1");
  assert.equal(reg!.owner.run_id, 3);
  const shown = JSON.stringify(reg!.owner);
  assert.ok(!shown.includes(root) && !shown.includes("while"), "ни пути, ни команды");
  fs.writeFileSync(path.join(root, "go"), "");
  const r = await p;
  assert.equal(r.ok, true);
  assert.equal(listRegistrations().length, 0);
});

test("проверка без owner — самостоятельный check с безопасной меткой", async (t) => {
  const { root, base } = setup(t);
  const p = runCheck(root, "while [ ! -f go ]; do sleep 0.02; done", base);
  await until(() => listRegistrations().length === 1);
  const o = listRegistrations()[0]!.owner;
  assert.equal(o.kind, "check");
  assert.equal(o.name, "Проверка");
  assert.equal(o.project_id, null);
  assert.equal(o.task_id, null);
  fs.writeFileSync(path.join(root, "go"), "");
  await p;
  assert.equal(listRegistrations().length, 0);
});

test("упавшая проверка очищает регистрацию", async (t) => {
  const { root, base } = setup(t);
  const r = await runCheck(root, "exit 3", base);
  assert.equal(r.ok, false);
  assert.equal(listRegistrations().length, 0);
});

test("отмена очищает регистрацию", async (t) => {
  const { root, base } = setup(t);
  const ac = new AbortController();
  const p = runCheck(root, "sleep 30", { ...base, signal: ac.signal });
  await until(() => listRegistrations().length === 1);
  ac.abort();
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(listRegistrations().length, 0);
});

test("таймаут очищает регистрацию", async (t) => {
  const { root, base } = setup(t);
  const r = await runCheck(root, "sleep 30", { ...base, timeoutMs: 300 });
  assert.equal(r.ok, false);
  assert.match(r.output, /прервана/);
  assert.equal(listRegistrations().length, 0);
});

test("сбой запуска без pid не оставляет регистрации", async (t) => {
  const { root, base } = setup(t);
  const r = await runCheck(root, "true", { ...base, sandboxExec: path.join(root, "нет-такого"), allowUnsandboxed: false });
  assert.equal(r.ok, false);
  assert.equal(listRegistrations().length, 0);
});

test("ожидание слота — не процесс: в очереди регистраций нет, у второй появляется после слота", async (t) => {
  const { root, base } = setup(t);
  const limit = () => 1;
  const queued: number[] = [];
  const first = runCheck(root, "while [ ! -f go ]; do sleep 0.02; done", { ...base, limit, owner: { task_id: "A-1" } });
  await until(() => listRegistrations().length === 1);
  const second = runCheck(root, "true", { ...base, limit, owner: { task_id: "B-1" }, onQueued: (n) => queued.push(n) });
  await until(() => queued.length === 1);
  assert.equal(listRegistrations().length, 1, "ждущая проверка не зарегистрирована");
  assert.equal(listRegistrations()[0]!.owner.task_id, "A-1");
  fs.writeFileSync(path.join(root, "go"), "");
  await Promise.all([first, second]);
  assert.equal(listRegistrations().length, 0);
});

test("быстрая проверка регистрируется так же", async (t) => {
  const { root, base } = setup(t);
  const p = runCheck(root, "while [ ! -f go ]; do sleep 0.02; done", { ...base, kind: "fast" });
  await until(() => listRegistrations().length === 1);
  assert.equal(listRegistrations()[0]!.owner.kind, "check");
  fs.writeFileSync(path.join(root, "go"), "");
  await p;
  assert.equal(listRegistrations().length, 0);
});

test("повтор отдельных тестов и повтор всей проверки — каждая группа регистрируется отдельно, одновременно не больше одной", async (t) => {
  const { root, base } = setup(t);
  fs.writeFileSync(path.join(root, "t.test.ts"), `import { test } from "node:test";\ntest("ok", () => {});\n`);
  const cmd = `if [ -f ran ]; then sleep 0.2; exit 0; fi; touch ran; sleep 0.2; echo "test at t.test.ts:1:1"; exit 1`;
  const keys = new Set<string>();
  let maxAtOnce = 0;
  const timer = setInterval(() => {
    const regs = listRegistrations();
    maxAtOnce = Math.max(maxAtOnce, regs.length);
    for (const r of regs) keys.add(r.owner.key);
  }, 3);
  t.after(() => clearInterval(timer));
  const r = await runCheck(root, cmd, base);
  clearInterval(timer);
  assert.equal(r.ok, true, r.output);
  assert.deepEqual(r.flaky, ["t.test.ts"]);
  assert.ok(keys.size >= 3, `первый запуск, повтор файла, повтор всей проверки: ${keys.size}`);
  assert.equal(maxAtOnce, 1);
  assert.equal(listRegistrations().length, 0);
});
