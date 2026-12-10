import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseExports, scopeMap, scopeMapBlock, sliceScope } from "../src/runner/context-slicer.ts";

function repo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-slicer-"));
  for (const [p, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), text);
  }
  return root;
}

test("parseExports: function/const/type/interface/class/enum, списки и default — без повторов", () => {
  const src = [
    "import x from 'y';",
    "export function foo() {}",
    "export async function bar() {}",
    "export const BAZ = 1;",
    "export type Qux = string;",
    "export interface Quux { a: number }",
    "export class Box {}",
    "export enum Color { Red }",
    "export { a, b as c };",
    "export type { T1 };",
    "function local() {}",
    "  export const notTop = 2;",
    "export default 42;",
    "export function foo() {}",
  ].join("\n");
  assert.deepEqual(parseExports(src), [
    "function foo",
    "function bar",
    "const BAZ",
    "type Qux",
    "interface Quux",
    "class Box",
    "enum Color",
    "a",
    "c",
    "type T1",
    "default",
  ]);
  assert.deepEqual(parseExports(""), []);
});

test("sliceScope: экспорты файлов scope и связанные тесты (по имени и по импорту)", () => {
  const root = repo({
    "app/server/package.json": "{}",
    "app/server/src/runner/stuck.ts": "export function createStuck() {}\nexport type StuckSignal = {};\n",
    "app/server/src/util.ts": "export const helper = 1;\n",
    "app/server/test/runner-stuck.test.ts": "import { createStuck } from '../src/runner/stuck.ts';\n",
    "app/server/test/other.test.ts": "import { helper } from \"../src/util.ts\";\n",
    "app/server/test/unrelated.test.ts": "import x from '../src/zzz.ts';\n",
    "app/server/node_modules/pkg/stuck.test.ts": "",
  });
  // под нагрузкой параллельных исполнителей бюджет по умолчанию (100 мс) может обрезать поиск тестов — фиксируем часы
  const slices = sliceScope(
    root,
    ["app/server/src/runner/stuck.ts", "app/server/src/util.ts", "app/server/test/runner-stuck.test.ts", "app/server/src/new.ts"],
    { now: () => 0 },
  );
  assert.deepEqual(slices, [
    {
      path: "app/server/src/runner/stuck.ts",
      missing: false,
      isTest: false,
      exports: ["function createStuck", "type StuckSignal"],
      tests: ["app/server/test/runner-stuck.test.ts"],
    },
    { path: "app/server/src/util.ts", missing: false, isTest: false, exports: ["const helper"], tests: ["app/server/test/other.test.ts"] },
    { path: "app/server/test/runner-stuck.test.ts", missing: false, isTest: true, exports: [], tests: [] },
    { path: "app/server/src/new.ts", missing: true, isTest: false, exports: [], tests: [] },
  ]);
  const block = scopeMapBlock(slices);
  assert.match(block, /^Карта scope/);
  assert.match(block, /- app\/server\/src\/runner\/stuck\.ts — экспорты: function createStuck, type StuckSignal; тесты: app\/server\/test\/runner-stuck\.test\.ts/);
  assert.match(block, /- app\/server\/src\/new\.ts — файла нет, создать/);
  assert.match(block, /- app\/server\/test\/runner-stuck\.test\.ts — тест/);
  assert.equal(block.split("\n").length, 5, "по строке на путь — компактно");
});

test("sliceScope: каталог в scope раскрывается в исходники; пути вне корня и маски пропускаются", () => {
  const root = repo({
    "lib/a.ts": "export const A = 1;\n",
    "lib/b.tsx": "export default function B() {}\n",
    "lib/readme.md": "# нет",
  });
  const slices = sliceScope(root, ["lib/", "../outside.ts", "lib/*.ts", ""], { now: () => 0 });
  assert.deepEqual(
    slices.map((s) => [s.path, s.exports]),
    [
      ["lib/a.ts", ["const A"]],
      ["lib/b.tsx", ["function B"]],
    ],
  );
});

test("scopeMap: пустой scope — пустая строка; бюджет времени исчерпан — экспорты не разбираются", () => {
  const root = repo({ "a.ts": "export const A = 1;\n" });
  assert.equal(scopeMap(root, []), "");
  let t = 0;
  const slices = sliceScope(root, ["a.ts"], { budgetMs: 100, now: () => (t += 1000) });
  assert.deepEqual(slices, [{ path: "a.ts", missing: false, isTest: false, exports: [], tests: [] }]);
  // повторный вызов даёт ту же карту
  assert.equal(scopeMap(root, ["a.ts"], { now: () => 0 }), scopeMap(root, ["a.ts"], { now: () => 0 }));
});

test("sliceScope: настоящий scope сервиса — экспорты и тесты по импорту, быстро", () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const scope = ["app/server/src/runner/worker-context.ts", "app/server/src/runner/stuck-detector.ts"];
  // под нагрузкой параллельных тестов бюджет по умолчанию может обрезать поиск — здесь проверяем содержание
  const map = scopeMap(root, scope, { now: () => 0 });
  // workerPrompt живёт в worker-prompt.ts и реэкспортируется из worker-context.ts
  assert.match(map, /workerPrompt/);
  assert.match(map, /function createStuckDetector/);
  assert.match(map, /runner-stuck-detector\.test\.ts/);
  // упоминание пути строкой (как в этом тесте) — не импорт
  assert.doesNotMatch(map.split("\n")[1]!, /runner-context-slicer\.test\.ts/);
  const t0 = performance.now();
  scopeMap(root, scope);
  const ms = performance.now() - t0;
  assert.ok(ms < 1000, `карта за ${ms.toFixed(0)} мс`);
});
