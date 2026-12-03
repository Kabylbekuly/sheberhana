import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FULL_STEPS, importsOf, planCheck, scanTests, showStep } from "./check-fast.ts";
import type { PlanContext, TestInfo } from "./check-fast.ts";

const appDir = fileURLToPath(new URL("..", import.meta.url));

const TESTS: TestInfo[] = [
  { file: "server/test/runner-check.test.ts", imports: ["server/src/runner/check.ts"] },
  { file: "server/test/runner-pool.test.ts", imports: ["server/src/runner/pool.ts"] },
  { file: "server/test/runner-pool-all.test.ts", imports: ["server/src/runner/pool.ts", "server/src/db/index.ts"] },
  { file: "server/test/projects-try-check.test.ts", imports: ["server/src/projects/try-check.ts"] },
  { file: "server/test/api-tasks.test.ts", imports: ["server/src/api/tasks.ts", "server/src/db/index.ts"] },
  { file: "server/test/db.test.ts", imports: ["server/src/db/index.ts", "server/test/helpers/scenario.ts"] },
];

const ctx = (gone: string[] = []): PlanContext => ({ serverTests: TESTS, exists: (f) => !gone.includes(f) });
const shown = (files: string[], c = ctx()) => planCheck(files, c).steps.map(showStep);

test("один файл сайта: typecheck web и vitest related — без server, shared и полного прогона", () => {
  const plan = planCheck(["web/src/pages/today/Today.tsx"], ctx());
  assert.deepEqual(plan.steps.map(showStep), [
    "$ npm run typecheck -w @sheberhana/web",
    "$ npm exec -w @sheberhana/web -- vitest related --run --passWithNoTests src/pages/today/Today.tsx",
  ]);
  assert.match(plan.reason, /^быстрый прогон: web/);
  assert.ok(plan.steps.every((s) => !s.cmd.includes("@sheberhana/server") && !s.cmd.includes("@sheberhana/shared")));
});

test("изменён shared или package.json — полный прогон", () => {
  for (const f of ["shared/src/project.ts", "package.json", "package-lock.json", "web/package.json"]) {
    const plan = planCheck(["web/src/App.tsx", f], ctx());
    assert.deepEqual(plan.steps, FULL_STEPS, f);
    assert.match(plan.reason, /^полный прогон/, f);
  }
});

test("файл app/ вне web/ и server/ — полный прогон; README.md в app/ — без прогона", () => {
  assert.deepEqual(planCheck(["scripts/dev.ts"], ctx()).steps, FULL_STEPS);
  assert.deepEqual(planCheck(["tsconfig.base.json"], ctx()).steps, FULL_STEPS);
  assert.deepEqual(planCheck(["README.md"], ctx()).steps, []);
});

test("пустой список — шагов нет", () => {
  const plan = planCheck([], ctx());
  assert.deepEqual(plan.steps, []);
  assert.match(plan.reason, /изменений в пакетах нет/);
});

test("модуль server: тесты по имени модуля и прямые импортёры", () => {
  assert.deepEqual(shown(["server/src/runner/pool.ts"]), [
    "$ npm run typecheck -w @sheberhana/server",
    "$ (cd server && node --test test/runner-pool-all.test.ts test/runner-pool.test.ts)",
  ]);
  // projects/try-check.ts → projects-try-check; db/index.ts — по импорту
  assert.deepEqual(shown(["server/src/projects/try-check.ts", "server/src/db/index.ts"]), [
    "$ npm run typecheck -w @sheberhana/server",
    "$ (cd server && node --test test/api-tasks.test.ts test/db.test.ts test/projects-try-check.test.ts test/runner-pool-all.test.ts)",
  ]);
});

test("изменённый тест и помощник тестов server", () => {
  assert.deepEqual(shown(["server/test/runner-check.test.ts", "server/test/helpers/scenario.ts"]), [
    "$ npm run typecheck -w @sheberhana/server",
    "$ (cd server && node --test test/db.test.ts test/runner-check.test.ts)",
  ]);
});

test("модуль server без тестов — только typecheck", () => {
  const plan = planCheck(["server/src/engines/new-engine.ts"], ctx());
  assert.deepEqual(plan.steps.map(showStep), ["$ npm run typecheck -w @sheberhana/server"]);
  assert.match(plan.reason, /только typecheck/);
});

test("server вне src/ и test/ — все тесты server", () => {
  assert.deepEqual(shown(["server/tsconfig.json"]), ["$ npm run typecheck -w @sheberhana/server", "$ npm test -w @sheberhana/server"]);
});

test("удалённые файлы сайта и файлы вне src/ — все тесты web", () => {
  assert.deepEqual(shown(["web/src/old.tsx"], ctx(["web/src/old.tsx"])), ["$ npm run typecheck -w @sheberhana/web", "$ npm test -w @sheberhana/web"]);
  assert.deepEqual(shown(["web/vite.config.ts"]), ["$ npm run typecheck -w @sheberhana/web", "$ npm test -w @sheberhana/web"]);
});

test("сайт и сервер вместе, повторы в списке не дублируют шаги", () => {
  const plan = planCheck(["web/src/a.ts", "web/src/a.ts", "server/src/runner/check.ts", ""], ctx());
  assert.deepEqual(plan.steps.map(showStep), [
    "$ npm run typecheck -w @sheberhana/web",
    "$ npm exec -w @sheberhana/web -- vitest related --run --passWithNoTests src/a.ts",
    "$ npm run typecheck -w @sheberhana/server",
    "$ (cd server && node --test test/runner-check.test.ts)",
  ]);
});

test("importsOf разрешает относительные импорты относительно app/", () => {
  const text = `import { a } from "../src/runner/check.ts";\nimport "./helpers/x.ts";\nconst m = await import("../src/db/index.ts");\nimport z from "zod";`;
  assert.deepEqual(importsOf("server/test/t.test.ts", text), [
    "server/src/runner/check.ts",
    "server/test/helpers/x.ts",
    "server/src/db/index.ts",
  ]);
});

test("scanTests на настоящем репозитории находит тест проверки и его импорт", () => {
  const tests = scanTests(appDir);
  const t = tests.find((x) => x.file === "server/test/runner-check.test.ts");
  assert.ok(t);
  assert.ok(t.imports.includes("server/src/runner/check.ts"));
  assert.ok(tests.every((x) => !path.isAbsolute(x.file)));
});
