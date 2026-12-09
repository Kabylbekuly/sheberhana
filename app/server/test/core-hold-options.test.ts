import { test } from "node:test";
import assert from "node:assert/strict";
import { holdOptions } from "../src/core/hold-options.ts";

test("сбои не предлагают варианты, даже если есть вопрос", () => {
  for (const reason of ["dev завершился, не закрыв задачу", "не удалось создать worktree", "проверить нельзя", "движок x не запустился (код 1)"]) {
    assert.deepEqual(holdOptions(`${reason}. Продолжать?`), []);
  }
});

test("части вопроса через или: обрезка пробелов и вопроса, от двух до четырёх", () => {
  assert.deepEqual(holdOptions("Контекст. A или B?"), ["A", "B"]);
  assert.deepEqual(holdOptions(" A  ИЛИ  B или C? "), ["A", "B", "C"]);
  assert.deepEqual(holdOptions("A или B или C или D или E?"), ["A", "B", "C", "D"]);
});

test("вопрос без альтернатив и пустые части используют общий ответ", () => {
  for (const reason of ["Продолжать?", "Нужно разрешить доступ", "или ?"]) {
    assert.deepEqual(holdOptions(reason), ["Да", "Нет", "Реши сам, как лучше"]);
  }
});

test("без вопроса — продолжение и самостоятельное решение", () => {
  for (const reason of ["", "Ждём релиза", "A или B"]) {
    assert.deepEqual(holdOptions(reason), ["Продолжай", "Реши сам, как лучше"]);
  }
});
