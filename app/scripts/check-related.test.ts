import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { showStep } from "./check-affected.ts";
import { diskTree, expandTestGlob, EXTRA_TEST_RULES, HUB_CAP, HUB_TESTS, planRelated, type Tree } from "./check-related.ts";

// Дерево app/ в памяти: путь от app/ → текст.
function fakeTree(files: Record<string, string>): Tree {
  return {
    list: (dir) => Object.keys(files).filter((f) => f.startsWith(`${dir}/`)),
    read: (f) => files[f] ?? "",
    exists: (f) => f in files,
  };
}

const cmds = (changed: string[], files: Record<string, string>) => planRelated(changed, fakeTree(files)).steps.map(showStep);
const imp = (...paths: string[]) => paths.map((p) => `import { x } from "${p}";`).join("\n");

const SERVER: Record<string, string> = {
  "server/src/runner/pick-agent.ts": "export const x = 1;",
  "server/src/runner/worker-claim.ts": imp("./pick-agent.ts"),
  "server/src/runner/unrelated.ts": "export const x = 2;",
  "server/test/pick-agent.test.ts": imp("../src/runner/pick-agent.ts"),
  "server/test/worker-claim.test.ts": imp("../src/runner/worker-claim.ts"),
  "server/test/runner-pick-agent-load.test.ts": "// то же имя",
  "server/test/unrelated.test.ts": imp("../src/runner/unrelated.ts"),
  "server/test/source-scan.test.ts": `const SRC_DIR = path.resolve(import.meta.dirname, "..", "src");\nfs.readFileSync(f);`,
  "server/test/temp-src.test.ts": `fs.mkdirSync(path.join(root, "src"));`,
};

test("изменений в app/ нет — ничего не гоняем", () => {
  assert.deepEqual(planRelated(["docs/GUIDE.md", "README.md"], fakeTree({})).steps, []);
});

test("сервер: прямые и через один файл импорты, то же имя, тесты, читающие исходники", () => {
  assert.deepEqual(cmds(["app/server/src/runner/pick-agent.ts"], SERVER), [
    "$ npm run typecheck",
    "$ node scripts/check-rules.ts",
    "$ (cd server && node --test --test-concurrency=2 test/pick-agent.test.ts test/runner-pick-agent-load.test.ts test/source-scan.test.ts test/worker-claim.test.ts)",
  ]);
});

test("сервер: изменённый тест — он сам; правка только тестов не тянет тесты, читающие исходники", () => {
  assert.deepEqual(cmds(["app/server/test/unrelated.test.ts"], SERVER), [
    "$ npm run typecheck",
    "$ node scripts/check-rules.ts",
    "$ (cd server && node --test --test-concurrency=2 test/unrelated.test.ts)",
  ]);
});

test("сервер: удалённый тест в список не попадает", () => {
  assert.deepEqual(cmds(["app/server/test/gone.test.ts"], SERVER), ["$ npm run typecheck", "$ node scripts/check-rules.ts"]);
});

test("сервер: через общий узел (его импортируют больше HUB_TESTS тестов) «через один файл» не идём", () => {
  const files: Record<string, string> = {
    "server/src/leaf.ts": "export const x = 1;",
    "server/src/api/app.ts": imp("../leaf.ts"),
  };
  for (let i = 0; i <= HUB_TESTS; i++) files[`server/test/api-${i}.test.ts`] = imp("../src/api/app.ts");
  files["server/test/direct.test.ts"] = imp("../src/leaf.ts");
  assert.deepEqual(cmds(["app/server/src/leaf.ts"], files), [
    "$ npm run typecheck",
    "$ node scripts/check-rules.ts",
    "$ (cd server && node --test --test-concurrency=2 test/direct.test.ts)",
  ]);
  // правка самого узла — все тесты, что его импортируют
  const own = cmds(["app/server/src/api/app.ts"], files);
  assert.equal(own.length, 3);
  assert.ok(own[2]!.includes(`test/api-${HUB_TESTS}.test.ts`));
});

// узел: N прямых тестов, M тестов через один файл (через промежуточный модуль), один тест с тем же именем
function hubTree(direct: number, viaMid: number): Record<string, string> {
  const files: Record<string, string> = {
    "server/src/core/board.ts": "export const x = 1;",
    "server/src/core/mid.ts": imp("./board.ts"),
    "server/test/board-stem.test.ts": "// то же имя",
  };
  for (let i = 0; i < direct; i++) files[`server/test/d-${i}.test.ts`] = imp("../src/core/board.ts");
  for (let i = 0; i < viaMid; i++) files[`server/test/m-${i}.test.ts`] = imp("../src/core/mid.ts");
  return files;
}
const testsIn = (step: string) => step.match(/test\/[\w.-]+\.test\.ts/g) ?? [];
// шаг с тестами сервера: ищем по папке, не по номеру (перед ним typecheck и check-rules)
const serverStep = <S extends { cwd: string }>(steps: S[]): S => steps.find((s) => s.cwd === "server")!;

test("узел выше порога: только прямые и тот же stem, в выводе «взято N из M»", () => {
  const plan = planRelated(["app/server/src/core/board.ts"], fakeTree(hubTree(HUB_CAP, HUB_TESTS)));
  const picked = testsIn(showStep(serverStep(plan.steps)));
  assert.equal(picked.length, HUB_CAP + 1);
  assert.ok(picked.includes("test/board-stem.test.ts") && picked.includes("test/d-0.test.ts"));
  assert.ok(!picked.some((t) => t.startsWith("test/m-")));
  assert.ok(plan.reasons.includes(`узел app/server/src/core/board.ts: взято ${HUB_CAP + 1} из ${HUB_CAP + HUB_TESTS + 1} тестов, остальное — полный прогон / CI`));
});

test("узел ниже порога: подбор как раньше, строки «узел» нет", () => {
  const plan = planRelated(["app/server/src/core/board.ts"], fakeTree(hubTree(5, 10)));
  assert.equal(testsIn(showStep(serverStep(plan.steps))).length, 16);
  assert.ok(!plan.reasons.some((r) => r.startsWith("узел ")));
});

test("узел выше порога + правило сценариев: ближние и scenarios-*, без дальних", () => {
  const files = { ...hubTree(15, HUB_TESTS), "server/test/scenarios-a.test.ts": "// сценарий" };
  const withRule = planRelated(["app/server/src/core/board.ts", "app/server/src/runner/x.ts"], fakeTree({ ...files, "server/src/runner/x.ts": "" }));
  const got = testsIn(showStep(serverStep(withRule.steps)));
  assert.ok(got.includes("test/scenarios-a.test.ts") && !got.some((t) => t.startsWith("test/m-")));
  assert.ok(withRule.reasons.some((r) => r.startsWith("узел app/server/src/core/board.ts: взято 17 из")));
});

test("короткое имя (db.ts) не тянет тесты по совпадению имени", () => {
  const files = { "server/src/db.ts": "", "server/test/db-backup.test.ts": "", "server/test/feedback.test.ts": "" };
  assert.deepEqual(cmds(["app/server/src/db.ts"], files), ["$ npm run typecheck", "$ node scripts/check-rules.ts"]);
});

const WEB: Record<string, string> = {
  "web/src/pages/plans/PlansPage.tsx": "",
  "web/src/pages/plans/plans.test.tsx": "",
  "web/src/pages/plans/detail/plan-page.test.tsx": "",
  "web/src/pages/board/board.test.tsx": "",
  "web/src/i18n/en/plans.ts": "",
  "web/src/i18n/i18n.test.tsx": "",
  "web/src/routes.tsx": "",
  "web/src/App.test.tsx": "",
  "web/src/test/helpers.tsx": "",
};

test("сайт: тесты той же папки экрана и словаря; корень src — тесты корня", () => {
  assert.deepEqual(cmds(["app/web/src/pages/plans/PlansPage.tsx", "app/web/src/i18n/en/plans.ts"], WEB), [
    "$ npm run typecheck",
    "$ node scripts/check-rules.ts",
    "$ (cd web && npx vitest run --maxWorkers=2 src/i18n/i18n.test.tsx src/pages/plans/detail/plan-page.test.tsx src/pages/plans/plans.test.tsx)",
  ]);
  assert.deepEqual(cmds(["app/web/src/routes.tsx"], WEB), [
    "$ npm run typecheck",
    "$ node scripts/check-rules.ts",
    "$ (cd web && npx vitest run --maxWorkers=2 src/App.test.tsx)",
  ]);
});

test("сайт: помощники тестов и настройки сборки — все тесты сайта", () => {
  for (const f of ["app/web/src/test/helpers.tsx", "app/web/vite.config.ts", "app/web/package.json"]) {
    assert.deepEqual(cmds([f], WEB), ["$ npm run typecheck", "$ node scripts/check-rules.ts", "$ (cd web && npx vitest run --maxWorkers=2)"], f);
  }
});

test("корневой package.json или lock — все тесты", () => {
  assert.deepEqual(cmds(["app/package-lock.json", "app/web/src/pages/plans/PlansPage.tsx"], WEB), ["$ npm run typecheck", "$ npm test"]);
});

test("shared и scripts: тесты в своих каталогах, запуск из своей папки", () => {
  const files = {
    "shared/src/project.ts": "",
    "shared/test/project.test.ts": imp("../src/project.ts"),
    "shared/test/other.test.ts": "",
    "scripts/test-part.ts": "",
    "scripts/test-part.test.ts": imp("./test-part.ts"),
    "scripts/changelog.test.ts": "",
  };
  assert.deepEqual(cmds(["app/shared/src/project.ts", "app/scripts/test-part.ts"], files), [
    "$ npm run typecheck",
    "$ node scripts/check-rules.ts",
    "$ (cd shared && node --test --test-concurrency=2 test/project.test.ts)",
    "$ node --test --test-concurrency=2 scripts/test-part.test.ts",
  ]);
});

const SCENARIO_SERVER: Record<string, string> = {
  "server/src/runner/worker.ts": "export const run = 1;",
  "server/src/runner/nested/helper.ts": "export const h = 1;",
  "server/src/runner-extra/other.ts": "export const o = 1;",
  "server/src/api/app.ts": "export const app = 1;",
  "server/src/kb/pages.ts": "export const kb = 1;",
  "server/test/helpers/scenario.ts": "export const s = 1;",
  "server/test/helpers/scenario-utils.ts": "export const u = 1;",
  "server/test/kb.test.ts": imp("../src/kb/pages.ts"),
  "server/test/scenarios-core.test.ts": "// сквозной сценарий ядра",
  "server/test/scenarios-review.test.ts": "// сквозной сценарий проверки",
  "server/test/scenarios-helper.ts": "// не тест",
};

test("правила EXTRA_TEST_RULES: правка src/runner/**, api/app.ts и helpers/scenario*.ts добавляет все scenarios-*.test.ts", () => {
  const expected = [
    "$ npm run typecheck",
    "$ node scripts/check-rules.ts",
    "$ (cd server && node --test --test-concurrency=2 test/scenarios-core.test.ts test/scenarios-review.test.ts)",
  ];
  for (const changed of [
    "app/server/src/runner/worker.ts",
    "app/server/src/runner/nested/helper.ts",
    "app/server/src/api/app.ts",
    "app/server/test/helpers/scenario.ts",
    "app/server/test/helpers/scenario-utils.ts",
  ]) {
    assert.deepEqual(cmds([changed], SCENARIO_SERVER), expected, changed);
  }
});

test("правила EXTRA_TEST_RULES: правка src/kb/ и соседних папок не добавляет scenarios-*.test.ts", () => {
  assert.deepEqual(cmds(["app/server/src/kb/pages.ts"], SCENARIO_SERVER), [
    "$ npm run typecheck",
    "$ node scripts/check-rules.ts",
    "$ (cd server && node --test --test-concurrency=2 test/kb.test.ts)",
  ]);
  assert.deepEqual(cmds(["app/server/src/runner-extra/other.ts"], SCENARIO_SERVER), [
    "$ npm run typecheck",
    "$ node scripts/check-rules.ts",
  ]);
});

test("правила EXTRA_TEST_RULES: маски тестов разворачиваются в реально существующие файлы", () => {
  const appDir = fileURLToPath(new URL("..", import.meta.url));
  const tree = diskTree(appDir);
  assert.ok(EXTRA_TEST_RULES.length > 0);
  for (const rule of EXTRA_TEST_RULES) {
    const matched = expandTestGlob(rule.tests, tree);
    assert.ok(matched.length > 0, `маска тестов не нашла ни одного файла: ${rule.tests}`);
    for (const rel of matched) {
      assert.ok(fs.existsSync(path.join(appDir, rel)), `файл из маски не существует: ${rel}`);
    }
  }
  const realScenarios = expandTestGlob("server/test/scenarios-*.test.ts", tree);
  assert.ok(realScenarios.includes("server/test/scenarios-core.test.ts"));
  const runnerSteps = planRelated(["app/server/src/runner/worker.ts"], tree).steps.map(showStep);
  const serverStep = runnerSteps.find((s) => s.startsWith("$ (cd server && "));
  assert.ok(serverStep, "должен быть шаг тестов сервера");
  for (const rel of realScenarios) {
    assert.ok(serverStep.includes(rel.slice("server/".length)), `в подбор не попал ${rel}`);
  }
});
