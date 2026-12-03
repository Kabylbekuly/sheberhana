import { test } from "node:test";
import assert from "node:assert/strict";
import { failedTests } from "../src/runner/check.ts";
import { mergeCheckNote } from "../src/runner/merge-queue.ts";

test("failedTests: node:test, vitest и TAP; без итогового заголовка и повторов", () => {
  const raw = [
    "✔ прошёл (1ms)",
    "✖ сервер: падает (12.5ms)",
    " \x1b[31m×\x1b[39m форма: занятый ID 20012ms",
    " FAIL  src/pages/task-form/task-form.test.tsx > форма: занятый ID",
    "not ok 3 - tap: падает",
    "✖ failing tests:",
    "✖ сервер: падает (12.5ms)",
    "ℹ fail 2",
  ].join("\n");
  assert.deepEqual(failedTests(raw), [
    "сервер: падает",
    "форма: занятый ID 20012ms",
    "src/pages/task-form/task-form.test.tsx > форма: занятый ID",
    "tap: падает",
  ]);
  assert.deepEqual(failedTests("всё хорошо\nℹ fail 0"), []);
});

test("mergeCheckNote: упавшие тесты и хвост; пустой вывод — пусто", () => {
  assert.equal(mergeCheckNote("", []), "");
  assert.equal(mergeCheckNote("итог\n", ["a", "b"]), "проверка при слиянии не прошла — упали: a; b\nконец вывода проверки:\nитог");
  assert.equal(mergeCheckNote("только вывод"), "проверка при слиянии не прошла — конец вывода проверки:\nтолько вывод");
});
