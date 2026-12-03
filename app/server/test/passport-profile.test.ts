import { test } from "node:test";
import assert from "node:assert/strict";
import { projectProfileBlock } from "../src/projects/profile.ts";

const empty = { name: "demo", description: "", stack: [], goal: "", rules: "" };

test("projectProfileBlock: пустой паспорт и пустой WORKFLOW — пустая строка, как раньше", () => {
  assert.equal(projectProfileBlock(empty), "");
  assert.equal(projectProfileBlock(empty, null), "");
  assert.equal(projectProfileBlock(empty, { done: [], protected: [] }), "");
});

test("projectProfileBlock: «готово, когда» и защищённые пути из WORKFLOW.md", () => {
  const block = projectProfileBlock(
    { ...empty, description: "Сервис", goal: "v0.1" },
    { done: ["тесты зелёные", "итог заполнен"], protected: [".github/", "migrations/"] },
  );
  assert.equal(
    block,
    ["О проекте «demo»:", "Описание: Сервис", "Текущая цель: v0.1", "Готово, когда: тесты зелёные; итог заполнен", "Не трогай: .github/, migrations/"].join("\n"),
  );
});

test("projectProfileBlock: без WORKFLOW блок прежний; WORKFLOW без паспорта всё равно попадает", () => {
  assert.equal(projectProfileBlock({ ...empty, goal: "g" }), "О проекте «demo»:\nТекущая цель: g");
  assert.equal(projectProfileBlock(empty, { done: [], protected: ["x/"] }), "О проекте «demo»:\nНе трогай: x/");
});
