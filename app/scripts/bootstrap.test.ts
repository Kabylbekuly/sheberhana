// Команда из пакета npm: bin/bootstrap.js копирует приложение в папку данных и передаёт копии аргументы.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LOCK, STAMP, copyDir, dataHome, ensureCopy, main, readStamp, underNodeModules } from "../bin/bootstrap.js";

const STAMP_OK = { version: "0.2.0", build: "abc1234" };

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-bootstrap-"));
}

/** Пакет как его кладёт npm: команда, отметка, замок под своим именем, node_modules (не копируется). */
function fakePackage(root: string, stamp: object | string = STAMP_OK): string {
  const pkg = path.join(root, "node_modules", "sheberhana");
  fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
  fs.mkdirSync(path.join(pkg, "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "bin", "sheberhana"), "#!/usr/bin/env node\n", { mode: 0o755 });
  fs.writeFileSync(path.join(pkg, "node_modules", "dep", "index.js"), "");
  fs.writeFileSync(path.join(pkg, LOCK), '{"lockfileVersion":3}\n');
  fs.writeFileSync(path.join(pkg, STAMP), typeof stamp === "string" ? stamp : JSON.stringify(stamp));
  return pkg;
}

test("underNodeModules: только папка внутри node_modules", () => {
  assert.equal(underNodeModules("/usr/local/lib/node_modules/sheberhana"), true);
  assert.equal(underNodeModules("/Users/u/.npm/_npx/1a2b/node_modules/sheberhana/"), true);
  assert.equal(underNodeModules("/repo/app"), false);
  assert.equal(underNodeModules("/Users/u/.sheberhana/app/0.2.0-abc1234"), false);
  assert.equal(underNodeModules("/x/node_modules_old/app"), false);
});

test("readStamp: версия и сборка; нет, испорчена, лишние символы — null", () => {
  const dir = tmp();
  try {
    assert.equal(readStamp(dir), null);
    fs.writeFileSync(path.join(dir, STAMP), "{не json");
    assert.equal(readStamp(dir), null);
    for (const bad of [{ version: "0.2.0" }, { version: "../x", build: "a" }, { version: "0.2.0", build: "a/b" }, { version: 2, build: "a" }, null]) {
      fs.writeFileSync(path.join(dir, STAMP), JSON.stringify(bad));
      assert.equal(readStamp(dir), null, JSON.stringify(bad));
    }
    fs.writeFileSync(path.join(dir, STAMP), JSON.stringify({ ...STAMP_OK, extra: 1 }));
    assert.deepEqual(readStamp(dir), STAMP_OK);
    fs.writeFileSync(path.join(dir, STAMP), JSON.stringify({ version: "0.2.0", build: "abc1234-dirty.1796540000" }));
    assert.deepEqual(readStamp(dir), { version: "0.2.0", build: "abc1234-dirty.1796540000" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dataHome и copyDir: SHEBERHANA_HOME или ~/.sheberhana, копия по версии и сборке", () => {
  assert.equal(dataHome({}, "/Users/u"), "/Users/u/.sheberhana");
  assert.equal(dataHome({ SHEBERHANA_HOME: "/data/sh" }, "/Users/u"), "/data/sh");
  assert.equal(copyDir("/Users/u/.sheberhana", STAMP_OK), "/Users/u/.sheberhana/app/0.2.0-abc1234");
});

test("ensureCopy: копия без node_modules, замок под обычным именем, права команды; повторно — та же копия, без перезаписи", () => {
  const root = tmp();
  try {
    const pkg = fakePackage(root);
    const home = path.join(root, "home");
    const target = ensureCopy(pkg, home, STAMP_OK);
    assert.equal(target, path.join(home, "app", "0.2.0-abc1234"));
    assert.deepEqual(readStamp(target), STAMP_OK);
    assert.ok(fs.existsSync(path.join(target, "package-lock.json")));
    assert.ok(!fs.existsSync(path.join(target, LOCK)));
    assert.ok(!fs.existsSync(path.join(target, "node_modules")));
    assert.equal(fs.statSync(path.join(target, "bin", "sheberhana")).mode & 0o111, 0o111);
    // зависимости, поставленные в копии, повторный запуск не трогает
    fs.mkdirSync(path.join(target, "node_modules"));
    assert.equal(ensureCopy(pkg, home, STAMP_OK), target);
    assert.ok(fs.existsSync(path.join(target, "node_modules")));
    assert.deepEqual(fs.readdirSync(path.join(home, "app")), ["0.2.0-abc1234"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ensureCopy: новая сборка — рядом со старой; папка без отметки на месте копии заменяется; временных папок не остаётся", () => {
  const root = tmp();
  try {
    const pkg = fakePackage(root);
    const home = path.join(root, "home");
    ensureCopy(pkg, home, STAMP_OK);
    const next = { version: "0.2.1", build: "def5678" };
    fs.writeFileSync(path.join(pkg, STAMP), JSON.stringify(next));
    // оборванная вручную копия: папка есть, отметки нет
    fs.mkdirSync(path.join(home, "app", "0.2.1-def5678", "server"), { recursive: true });
    const target = ensureCopy(pkg, home, next);
    assert.deepEqual(readStamp(target), next);
    assert.ok(!fs.existsSync(path.join(target, "server")));
    assert.deepEqual(fs.readdirSync(path.join(home, "app")).sort(), ["0.2.0-abc1234", "0.2.1-def5678"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("main: без аргументов — install копии; аргументы и окружение передаются как есть; код выхода копии", () => {
  const root = tmp();
  try {
    const pkg = fakePackage(root);
    const env = { SHEBERHANA_HOME: path.join(root, "home"), SHEBERHANA_PORT: "4399" };
    const calls: { cmd: string; args: string[]; env: unknown }[] = [];
    const spawnSync = (cmd: string, args: string[], o: { env: unknown }) => {
      calls.push({ cmd, args, env: o.env });
      return { status: calls.length === 1 ? 0 : 3 };
    };
    const target = path.join(root, "home", "app", "0.2.0-abc1234");
    assert.equal(main([], { appDir: pkg, env, spawnSync, node: "/opt/node", log: () => {} }), 0);
    assert.equal(main(["logs", "-n", "5"], { appDir: pkg, env, spawnSync, node: "/opt/node", log: () => {} }), 3);
    assert.deepEqual(calls, [
      { cmd: "/opt/node", args: [path.join(target, "bin", "sheberhana"), "install"], env },
      { cmd: "/opt/node", args: [path.join(target, "bin", "sheberhana"), "logs", "-n", "5"], env },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("main: нет отметки, копия не удалась, запуск не удался — код 1 с понятной строкой, копию не запускаем", () => {
  const root = tmp();
  try {
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    let spawned = 0;
    const spawnSync = () => {
      spawned++;
      return { status: 0 };
    };
    const noStamp = fakePackage(root, "{");
    assert.equal(main(["status"], { appDir: noStamp, env: { SHEBERHANA_HOME: path.join(root, "h1") }, spawnSync, log }), 1);
    assert.match(lines.at(-1)!, /нет отметки PACKAGED/);
    // папка данных — файл: скопировать некуда
    const pkg = fakePackage(path.join(root, "b"));
    fs.writeFileSync(path.join(root, "h2"), "");
    assert.equal(main(["status"], { appDir: pkg, env: { SHEBERHANA_HOME: path.join(root, "h2") }, spawnSync, log }), 1);
    assert.match(lines.at(-1)!, /не удалось скопировать приложение/);
    assert.equal(spawned, 0);
    const broken = () => ({ status: null, error: new Error("ENOENT node") });
    assert.equal(main(["status"], { appDir: pkg, env: { SHEBERHANA_HOME: path.join(root, "h3") }, spawnSync: broken, log }), 1);
    assert.match(lines.at(-1)!, /не удалось запустить .*ENOENT node/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
