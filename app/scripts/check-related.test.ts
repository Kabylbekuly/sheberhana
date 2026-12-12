import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { showStep } from "./check-affected.ts";
import { diskTree, expandTestGlob, EXTRA_TEST_RULES, HUB_CAP, HUB_TESTS, planRelated, testCacheKey, type Tree } from "./check-related.ts";
import type { TimingsStore } from "./test-timings.ts";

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

const timingsOf = (ms: Record<string, number>): TimingsStore => ({
  version: 1,
  files: Object.fromEntries(Object.entries(ms).map(([f, m]) => [f, { ms: m, at: "2026-12-09T00:00:00.000Z" }])),
});

const BUDGET_SERVER: Record<string, string> = {
  "server/src/core/board.ts": "export const x = 1;",
  "server/src/core/mid.ts": imp("./board.ts"),
  "server/test/changed.test.ts": "// изменённый тест",
  "server/test/board.test.ts": imp("../src/core/board.ts"),
  "server/test/mid.test.ts": imp("../src/core/mid.ts"),
  "server/test/source-scan.test.ts": `const SRC_DIR = path.resolve(import.meta.dirname, "..", "src");`,
};
const BUDGET_CHANGED = ["app/server/src/core/board.ts", "app/server/test/changed.test.ts"];
const BUDGET_TIMINGS = timingsOf({
  "server/test/changed.test.ts": 1000,
  "server/test/board.test.ts": 1000,
  "server/test/mid.test.ts": 5000,
  "server/test/source-scan.test.ts": 5000,
});

test("бюджет: тесты по приоритету (изменённый → прямой → через один → сканер), отложенные в CI", () => {
  const plan = planRelated(BUDGET_CHANGED, fakeTree(BUDGET_SERVER), 1, "app/", EXTRA_TEST_RULES, { timings: BUDGET_TIMINGS, budgetMs: 2500 });
  assert.deepEqual(testsIn(showStep(serverStep(plan.steps))), ["test/board.test.ts", "test/changed.test.ts"]);
  assert.ok(plan.reasons.includes("отложено бюджетом: 2 тестов (~10 с) — полный прогон / CI"));
});

test("бюджет: хотя бы один тест области остаётся даже при бюджете меньше его времени", () => {
  for (const budgetMs of [1000, 1]) {
    const plan = planRelated(BUDGET_CHANGED, fakeTree(BUDGET_SERVER), 1, "app/", EXTRA_TEST_RULES, { timings: BUDGET_TIMINGS, budgetMs });
    assert.deepEqual(testsIn(showStep(serverStep(plan.steps))), ["test/changed.test.ts"], `бюджет ${budgetMs}`);
  }
});

test("бюджет: без opts и с бюджетом больше оценки — прежний план", () => {
  const plain = planRelated(BUDGET_CHANGED, fakeTree(BUDGET_SERVER));
  assert.equal(testsIn(showStep(serverStep(plain.steps))).length, 4);
  assert.ok(!plain.reasons.some((r) => r.startsWith("отложено")));
  const wide = planRelated(BUDGET_CHANGED, fakeTree(BUDGET_SERVER), 2, "app/", EXTRA_TEST_RULES, { timings: BUDGET_TIMINGS, budgetMs: 10 ** 9 });
  assert.deepEqual(wide.steps, plain.steps);
  assert.deepEqual(wide.reasons, plain.reasons);
  const off = planRelated(BUDGET_CHANGED, fakeTree(BUDGET_SERVER), 2, "app/", EXTRA_TEST_RULES, { timings: BUDGET_TIMINGS, budgetMs: 0 });
  assert.deepEqual(off.steps, plain.steps);
});

const ROOT_AREAS: Record<string, string> = {
  "shared/test/a1.test.ts": "",
  "shared/test/a2.test.ts": "",
  "server/test/b1.test.ts": "",
  "server/test/b2.test.ts": "",
  "scripts/c1.test.ts": "",
  "scripts/c2.test.ts": "",
  "web/src/x1.test.tsx": "",
  "web/src/x2.test.tsx": "",
};

test("корневой package.json с бюджетом: все тесты кандидатами, по одному на область, остальное — CI", () => {
  const plan = planRelated(["app/package.json"], fakeTree(ROOT_AREAS), 1, "app/", EXTRA_TEST_RULES, { budgetMs: 3000 });
  assert.deepEqual(plan.steps.map(showStep), [
    "$ npm run typecheck",
    "$ node scripts/check-rules.ts",
    "$ (cd shared && node --test --test-concurrency=1 test/a1.test.ts)",
    "$ (cd server && node --test --test-concurrency=1 test/b1.test.ts)",
    "$ node --test --test-concurrency=1 scripts/c1.test.ts",
    "$ (cd web && npx vitest run --maxWorkers=1 src/x1.test.tsx)",
  ]);
  assert.ok(plan.reasons.some((r) => r.includes("остальное — CI")));
  assert.ok(plan.reasons.includes("отложено бюджетом: 4 тестов (~12 с) — полный прогон / CI"));
});

test("корневой package.json с бюджетом 0 — прежний npm test", () => {
  const plan = planRelated(["app/package.json"], fakeTree(ROOT_AREAS), 2, "app/", EXTRA_TEST_RULES, { budgetMs: 0 });
  assert.deepEqual(plan.steps.map(showStep), ["$ npm run typecheck", "$ npm test"]);
});

test("кэш: тест с тем же ключом пропускается, в выводе «из кэша»", () => {
  const plan = planRelated(["app/server/src/runner/pick-agent.ts"], fakeTree(SERVER), 2, "app/", EXTRA_TEST_RULES, {
    cached: (t) => t === "server/test/pick-agent.test.ts",
  });
  const picked = testsIn(showStep(serverStep(plan.steps)));
  assert.ok(!picked.includes("test/pick-agent.test.ts"));
  assert.deepEqual(picked, ["test/runner-pick-agent-load.test.ts", "test/source-scan.test.ts", "test/worker-claim.test.ts"]);
  assert.ok(plan.reasons.includes("из кэша: 1 тестов"));
});

test("кэш: сканеры и тесты сайта не пропускаются никогда", () => {
  const plan = planRelated(
    ["app/server/src/runner/pick-agent.ts", "app/web/src/pages/plans/PlansPage.tsx"],
    fakeTree({ ...SERVER, ...WEB }),
    2,
    "app/",
    EXTRA_TEST_RULES,
    { cached: () => true },
  );
  assert.deepEqual(testsIn(showStep(serverStep(plan.steps))), ["test/source-scan.test.ts"]);
  const webStep = plan.steps.find((s) => s.cwd === "web")!;
  assert.ok(webStep, "тесты сайта остаются в плане");
  assert.ok(showStep(webStep).includes("src/pages/plans/plans.test.tsx"));
  assert.ok(plan.reasons.includes("из кэша: 3 тестов"));
});

test("ключ кэша: правка транзитивного импорта меняет ключ, чужого файла и lock — нет", () => {
  const files: Record<string, string> = {
    "server/test/key.test.ts": imp("../src/a.ts"),
    "server/src/a.ts": imp("./b.ts"),
    "server/src/b.ts": "export const b = 1;",
    "server/src/other.ts": "export const o = 1;",
  };
  const key = (lock = "lock") => testCacheKey(fakeTree(files), "server/test/key.test.ts", lock);
  const base = key();
  files["server/src/other.ts"] = "export const o = 2;";
  assert.equal(key(), base, "чужой файл ключ не меняет");
  files["server/src/b.ts"] = "export const b = 2;";
  const changed = key();
  assert.notEqual(changed, base, "транзитивный импорт меняет ключ");
  assert.equal(key(), changed);
  assert.notEqual(key("lock2"), changed, "другой lock-хэш меняет ключ");
});

test("ключ кэша: @sheberhana/shared тянет все shared/src/**", () => {
  const files: Record<string, string> = {
    "server/test/sh.test.ts": `import { x } from "@sheberhana/shared";`,
    "shared/src/index.ts": "export const x = 1;",
    "shared/src/deep/other.ts": "export const y = 1;",
  };
  const key = () => testCacheKey(fakeTree(files), "server/test/sh.test.ts", "lock");
  const base = key();
  files["shared/src/deep/other.ts"] = "export const y = 2;";
  assert.notEqual(key(), base);
});

test("вложенные тесты: внутри исполнителя тест только из nestedTest не отбирается, снаружи и при слиянии — отбирается", () => {
  const files = {
    ...SERVER,
    "server/test/seatbelt.test.ts": `${imp("../src/runner/pick-agent.ts")}\nnestedTest("a", () => {});`,
    "server/test/mixed.test.ts": `${imp("../src/runner/pick-agent.ts")}\nnestedTest("a", () => {});\ntest("b", () => {});`,
  };
  const picked = (opts?: { skipNested?: boolean }) =>
    planRelated(["app/server/src/runner/pick-agent.ts"], fakeTree(files), 2, "app/", EXTRA_TEST_RULES, opts)
      .steps.map(showStep)
      .join("\n");
  const inside = picked({ skipNested: true });
  assert.ok(!inside.includes("seatbelt.test.ts"), inside);
  assert.ok(inside.includes("mixed.test.ts"), "смешанный файл идёт: обычные тесты нужны");
  assert.ok(picked({ skipNested: false }).includes("seatbelt.test.ts"));
  assert.ok(picked().includes("seatbelt.test.ts"));
});

const SHARED_INDEX: Record<string, string> = {
  "shared/src/index.ts": "export const x = 1;",
  "shared/src/index-b.ts": "export const y = 1;",
  "shared/src/other.ts": "export const z = 1;",
  "shared/test/index-blocks.test.ts": `fs.readFileSync(new URL("../src/index.ts", import.meta.url));`,
  "shared/test/other.test.ts": imp("../src/other.ts"),
  "shared/test/slow.test.ts": imp("../src/index.ts"),
};

const sharedTests = (plan: ReturnType<typeof planRelated>) => plan.tests.filter((t) => t.kind === "node").flatMap((t) => t.tests);

test("правка shared/src/index.ts и index-b.ts всегда берёт index-blocks.test.ts", () => {
  for (const f of ["app/shared/src/index.ts", "app/shared/src/index-b.ts"]) {
    assert.ok(sharedTests(planRelated([f], fakeTree(SHARED_INDEX))).includes("shared/test/index-blocks.test.ts"), f);
  }
});

test("index-blocks.test.ts входит в план при крошечном бюджете и при кэше «прошёл»", () => {
  const timings: TimingsStore = { version: 1, files: { "shared/test/slow.test.ts": { ms: 60000 }, "shared/test/index-blocks.test.ts": { ms: 60000 } } as never };
  for (const budgetMs of [1, 1000]) {
    const plan = planRelated(["app/shared/src/index.ts"], fakeTree(SHARED_INDEX), 1, "app/", EXTRA_TEST_RULES, { timings, budgetMs, cached: () => true });
    assert.ok(sharedTests(plan).includes("shared/test/index-blocks.test.ts"), `бюджет ${budgetMs}`);
    const step = plan.tests.find((t) => t.kind === "node")!;
    assert.ok(!step.cacheable.includes("shared/test/index-blocks.test.ts"));
  }
});

test("правка другого модуля shared не добавляет index-blocks.test.ts", () => {
  assert.deepEqual(sharedTests(planRelated(["app/shared/src/other.ts"], fakeTree(SHARED_INDEX))), ["shared/test/other.test.ts"]);
});
