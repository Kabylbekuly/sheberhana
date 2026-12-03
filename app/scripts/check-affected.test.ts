import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureDependencies } from "./check-affected.ts";
import { planAffected, showStep } from "./check-affected.ts";

const cmds = (files: string[]) => planAffected(files).steps.map(showStep);

for (const mode of ["same", "install", "recover", "unavailable", "copy-fails"] as const) {
  test(`dependencies: ${mode}`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "deps-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const app = path.join(root, "task");
    const main = path.join(root, "main");
    for (const dir of [app, main]) {
      fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true });
      fs.writeFileSync(path.join(dir, "package-lock.json"), dir === main && mode === "unavailable" ? "other" : "lock");
    }
    if (mode !== "same") fs.writeFileSync(path.join(app, "node_modules/.sheberhana-lock-hash"), "old");
    if (mode === "recover") {
      fs.mkdirSync(path.join(main, "web/node_modules"), { recursive: true });
      fs.writeFileSync(path.join(main, "web/node_modules/fixture"), "workspace");
    }
    const calls: string[][] = [];
    const run = (cmd: string[]) => {
      calls.push(cmd);
      if (cmd[0] === "npm") return mode === "install" ? 0 : 1;
      if (mode === "copy-fails") return 1;
      fs.cpSync(cmd[2]!, cmd[3]!, { recursive: true });
      return 0;
    };
    if (mode === "unavailable" || mode === "copy-fails") {
      assert.throws(() => ensureDependencies(app, main, run, () => {}), /зависимости/);
      assert.equal(fs.existsSync(path.join(app, "node_modules/.sheberhana-lock-hash")), mode === "unavailable");
    } else {
      ensureDependencies(app, main, run, () => {});
      assert.equal(calls.length, mode === "same" ? 0 : mode === "install" ? 1 : 3);
      if (mode === "recover") assert.equal(fs.readFileSync(path.join(app, "web/node_modules/fixture"), "utf8"), "workspace");
      if (calls.length) assert.deepEqual(calls[0], ["npm", "ci", "--prefer-offline"]);
      calls.length = 0;
      ensureDependencies(app, null, run, () => {});
      assert.equal(calls.length, 0);
    }
  });
}

test("серверная задача: тесты сервера и typecheck, сайт не трогаем", () => {
  assert.deepEqual(cmds(["app/server/src/runner/merge-queue.ts"]), ["$ npm test -w @sheberhana/server", "$ npm run typecheck"]);
});

test("веб-задача: тесты сайта и typecheck, сервер не трогаем", () => {
  assert.deepEqual(cmds(["app/web/src/App.tsx"]), ["$ npm test -w @sheberhana/web", "$ npm run typecheck"]);
});

test("shared: тесты shared и сервера, vitest сайта нет", () => {
  assert.deepEqual(cmds(["app/shared/src/task.ts"]), ["$ npm test -w @sheberhana/shared", "$ npm test -w @sheberhana/server", "$ npm run typecheck"]);
});

test("scripts: тесты scripts и typecheck", () => {
  assert.deepEqual(cmds(["app/scripts/sheberhana.ts"]), ["$ node --test scripts/*.test.ts", "$ npm run typecheck"]);
});

test("несколько областей — каждая один раз", () => {
  assert.deepEqual(cmds(["app/server/a.ts", "app/server/b.ts", "app/web/x.ts"]), [
    "$ npm test -w @sheberhana/server",
    "$ npm test -w @sheberhana/web",
    "$ npm run typecheck",
  ]);
});

test("только docs и прочее вне app — ничего", () => {
  const p = planAffected(["docs/IMPROVEMENTS.md", "README.md"]);
  assert.deepEqual(p.steps, []);
  assert.match(p.reasons.join(" "), /нет/);
});

test("app/package.json — все тесты", () => {
  assert.deepEqual(cmds(["app/package.json"]), ["$ npm test", "$ npm run typecheck"]);
});

test("вывод объясняет каждый шаг", () => {
  const p = planAffected(["app/server/x.ts", "app/web/y.ts"]);
  assert.equal(p.reasons.length, p.steps.length);
  assert.match(p.reasons[0]!, /server/);
});
