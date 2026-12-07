import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tryCheck } from "../src/projects/try-check.ts";

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-try-")));
}

test("успех", async () => {
  const r = await tryCheck(tmp(), "echo ok");
  assert.equal(r.ok, true);
  assert.equal(r.code, 0);
  assert.equal(r.timed_out, false);
  assert.match(r.output, /ok/);
});

test("ненулевой код", async () => {
  const r = await tryCheck(tmp(), "echo плохо; exit 3");
  assert.equal(r.ok, false);
  assert.equal(r.code, 3);
  assert.match(r.output, /плохо/);
});

test("таймаут убивает команду и потомков", async () => {
  const dir = tmp();
  const t = Date.now();
  const r = await tryCheck(dir, "sleep 5 & echo $! > pid.txt; wait", { timeoutSec: 1 });
  assert.ok(Date.now() - t < 3000);
  assert.equal(r.ok, false);
  assert.equal(r.timed_out, true);
  assert.equal(r.output.match(/проверка прервана/g)?.length, 1);
  const pid = Number(fs.readFileSync(path.join(dir, "pid.txt"), "utf8").trim());
  await new Promise((res) => setTimeout(res, 100));
  assert.throws(() => process.kill(pid, 0));
});

test("cwd и чистое окружение", async () => {
  const dir = tmp();
  process.env.SHEBERHANA_SECRET_TEST = "x";
  try {
    const r = await tryCheck(dir, "pwd; echo v=$SHEBERHANA_SECRET_TEST.");
    assert.ok(r.output.includes(dir));
    assert.match(r.output, /v=\./);
  } finally {
    delete process.env.SHEBERHANA_SECRET_TEST;
  }
});

test("длинный вывод обрезается до 60 строк", async () => {
  const r = await tryCheck(tmp(), "seq 1 1000");
  const l = r.output.split("\n");
  assert.equal(l.length, 60);
  assert.equal(l[59], "1000");
});

test("пустая команда", async () => {
  await assert.rejects(() => tryCheck(tmp(), "  "), /Команда check пуста/);
});
