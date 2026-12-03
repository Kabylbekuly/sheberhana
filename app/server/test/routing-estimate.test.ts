import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_BODY } from "../src/core/taskfile.ts";
import { estimateComplexity } from "../src/routing/estimate.ts";

test("роли и сиды с 1–2 путями — лёгкая", () => {
  const r = estimateComplexity({ title: "Создать роли и сиды", scope: ["app/server/src/seed.ts"] });
  assert.equal(r.level, "easy");
  assert.match(r.reason, /^лёгкая: /);
});

test("убрать мусор — лёгкая", () => {
  assert.equal(estimateComplexity({ title: "Убрать мусор: удалить старые файлы" }).level, "easy");
});

test("схема БД с миграциями и shared — сложная", () => {
  const r = estimateComplexity({ title: "Спроектировать схему БД", scope: ["app/server/src/db/migrations.ts", "app/shared/src/x.ts"] });
  assert.equal(r.level, "hard");
  assert.match(r.reason, /^сложная: /);
});

test("пустая задача — обычная", () => {
  const r = estimateComplexity({ title: "Задача" });
  assert.equal(r.level, "normal");
  assert.equal(r.reason, "обычная: явных признаков нет");
});

test("только docs/*.md — легче", () => {
  const docs = ["docs/a.md", "docs/b.md", "docs/c.md"];
  assert.match(estimateComplexity({ title: "Задача", scope: docs }).reason, /доки/);
  const code = estimateComplexity({ title: "Задача", scope: ["src/a.ts", "src/b.ts", "src/c.ts"] });
  assert.equal(code.reason, "обычная: явных признаков нет");
  assert.equal(estimateComplexity({ title: "Переименовать", scope: docs }).level, "easy");
});

test("12 путей — тяжелее", () => {
  const scope = Array.from({ length: 12 }, (_, k) => `src/f${k}.ts`);
  assert.equal(estimateComplexity({ title: "Задача", scope }).level, "normal");
  const more = estimateComplexity({ title: "Спроектировать схему", scope });
  assert.equal(more.level, "hard");
  assert.match(more.reason, /12 путей/);
});

test("пустые пункты шаблона не считаются", () => {
  assert.equal(estimateComplexity({ title: "Задача", body: DEFAULT_BODY }).reason, "обычная: явных признаков нет");
  const nine = `## Что сделать\n${Array.from({ length: 9 }, (_, k) => `- [ ] п${k}`).join("\n")}\n- [ ]\n## Критерии готовности\n- [ ] а\n`;
  assert.match(estimateComplexity({ title: "Задача", body: nine }).reason, /9 пунктов/);
});

test("HTML-комментарии не считаются", () => {
  const r = estimateComplexity({ title: "Задача", body: "## Цель\n<!-- схема архитектура миграции -->" });
  assert.equal(r.level, "normal");
});

test("одинаковый вход — одинаковый ответ, reason ≤ 140", () => {
  const input = {
    title: "Спроектировать безопасную архитектуру: схема, миграции, транзакции, гонки, параллельность",
    scope: ["db/migrations.ts", "shared/x.ts", "core/a.ts", "schema.sql", "types.ts"],
    depends_on: ["A", "B"],
  };
  const a = estimateComplexity(input);
  assert.deepEqual(estimateComplexity(input), a);
  assert.ok(a.reason.length <= 140);
  assert.equal(a.level, "hard");
});
