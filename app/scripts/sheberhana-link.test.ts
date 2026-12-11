import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Fail, linkCommandFiles } from "./sheberhana.ts";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sheber-link-"));
}

test("ссылки: создаёт каталог и обе команды с полным путём", () => {
  const home = tmp();
  const dir = path.join(home, ".local", "bin");
  const target = "/repo/app/bin/sheberhana";
  const res = linkCommandFiles(dir, target);
  assert.deepEqual(res.map((r) => r.state), ["created", "created"]);
  for (const n of ["sheberhana", "sheber"]) {
    assert.equal(fs.readlinkSync(path.join(dir, n)), target);
    assert.ok(path.isAbsolute(fs.readlinkSync(path.join(dir, n))));
  }
});

test("ссылки: повтор безопасен, прежняя своя ссылка обновляется", () => {
  const dir = path.join(tmp(), "bin");
  linkCommandFiles(dir, "/old/app/bin/sheberhana");
  assert.deepEqual(linkCommandFiles(dir, "/old/app/bin/sheberhana").map((r) => r.state), ["same", "same"]);
  assert.deepEqual(linkCommandFiles(dir, "/new/app/bin/sheberhana").map((r) => r.state), ["updated", "updated"]);
  assert.equal(fs.readlinkSync(path.join(dir, "sheber")), "/new/app/bin/sheberhana");
});

test("ссылки: чужой файл и чужая ссылка не затираются", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "sheberhana"), "mine");
  fs.symlinkSync("/usr/bin/other", path.join(dir, "sheber"));
  const res = linkCommandFiles(dir, "/repo/app/bin/sheberhana");
  assert.deepEqual(res.map((r) => r.state), ["foreign", "foreign"]);
  assert.equal(fs.readFileSync(path.join(dir, "sheberhana"), "utf8"), "mine");
  assert.equal(fs.readlinkSync(path.join(dir, "sheber")), "/usr/bin/other");
});

test("ссылки: ошибка ФС — Fail с причиной", () => {
  const file = path.join(tmp(), "f");
  fs.writeFileSync(file, "x");
  assert.throws(() => linkCommandFiles(path.join(file, "bin"), "/t"), Fail);
});
