import { test } from "node:test";
import assert from "node:assert/strict";
import { showStep } from "./check-affected.ts";
import { HUB_TESTS, planRelated, type Tree } from "./check-related.ts";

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
  "server/test/file-length.test.ts": `const SRC_DIR = path.resolve(import.meta.dirname, "..", "src");\nfs.readFileSync(f);`,
  "server/test/temp-src.test.ts": `fs.mkdirSync(path.join(root, "src"));`,
};

test("изменений в app/ нет — ничего не гоняем", () => {
  assert.deepEqual(planRelated(["docs/GUIDE.md", "README.md"], fakeTree({})).steps, []);
});

test("сервер: прямые и через один файл импорты, то же имя, тесты, читающие исходники", () => {
  assert.deepEqual(cmds(["app/server/src/runner/pick-agent.ts"], SERVER), [
    "$ npm run typecheck",
    "$ (cd server && node --test --test-concurrency=2 test/file-length.test.ts test/pick-agent.test.ts test/runner-pick-agent-load.test.ts test/worker-claim.test.ts)",
  ]);
});

test("сервер: изменённый тест — он сам; правка только тестов не тянет тесты, читающие исходники", () => {
  assert.deepEqual(cmds(["app/server/test/unrelated.test.ts"], SERVER), [
    "$ npm run typecheck",
    "$ (cd server && node --test --test-concurrency=2 test/unrelated.test.ts)",
  ]);
});

test("сервер: удалённый тест в список не попадает", () => {
  assert.deepEqual(cmds(["app/server/test/gone.test.ts"], SERVER), ["$ npm run typecheck"]);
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
    "$ (cd server && node --test --test-concurrency=2 test/direct.test.ts)",
  ]);
  // правка самого узла — все тесты, что его импортируют
  const own = cmds(["app/server/src/api/app.ts"], files);
  assert.equal(own.length, 2);
  assert.ok(own[1]!.includes(`test/api-${HUB_TESTS}.test.ts`));
});

test("короткое имя (db.ts) не тянет тесты по совпадению имени", () => {
  const files = { "server/src/db.ts": "", "server/test/db-backup.test.ts": "", "server/test/feedback.test.ts": "" };
  assert.deepEqual(cmds(["app/server/src/db.ts"], files), ["$ npm run typecheck"]);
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
    "$ (cd web && npx vitest run --maxWorkers=2 src/i18n/i18n.test.tsx src/pages/plans/detail/plan-page.test.tsx src/pages/plans/plans.test.tsx)",
  ]);
  assert.deepEqual(cmds(["app/web/src/routes.tsx"], WEB), [
    "$ npm run typecheck",
    "$ (cd web && npx vitest run --maxWorkers=2 src/App.test.tsx)",
  ]);
});

test("сайт: помощники тестов и настройки сборки — все тесты сайта", () => {
  for (const f of ["app/web/src/test/helpers.tsx", "app/web/vite.config.ts", "app/web/package.json"]) {
    assert.deepEqual(cmds([f], WEB), ["$ npm run typecheck", "$ (cd web && npx vitest run --maxWorkers=2)"], f);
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
    "$ (cd shared && node --test --test-concurrency=2 test/project.test.ts)",
    "$ node --test --test-concurrency=2 scripts/test-part.test.ts",
  ]);
});
