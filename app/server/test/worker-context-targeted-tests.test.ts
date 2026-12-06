import { test } from "node:test";
import assert from "node:assert/strict";
import type { EngineJob } from "../src/engines/types.ts";
import { workerPrompt } from "../src/runner/worker-context.ts";

const job = (allowedCommands: string[]) =>
  ({ agent: "dev-1", taskId: "T-1", taskFile: "/t.md", cwd: "/wt", allowedCommands }) as unknown as EngineJob;

const RULE = /проверяй себя тестовыми файлами рядом с изменёнными \(node --test app\/server\/test\/<файл>\.test\.ts, npx vitest run <файл>\)/;
const NO_FULL = /весь набор \(npm test без файла\) не запускай: его прогоняет GitHub CI, а done сам проверит связанные тесты/;

test("без проверки правила о точечных тестах нет", () => {
  for (const check of ["", "   "]) {
    const p = workerPrompt(job(["npm test"]), "h", check);
    assert.doesNotMatch(p, RULE);
    assert.doesNotMatch(p, /npm test без файла/);
  }
});

test("с запускаемой проверкой: правило есть, check:related не называется, если проверка его не упоминает", () => {
  const p = workerPrompt(job(["node --test"]), "h", "node --test");
  assert.match(p, RULE);
  assert.match(p, NO_FULL);
  assert.doesNotMatch(p, /check:related/);
  // старый текст на месте, правило идёт сразу после строки о check и перед строкой «не сдавайся»
  const lines = p.split("\n");
  const at = lines.findIndex((l) => RULE.test(l));
  assert.equal(lines[at - 1], "- проверяй себя командой из поля check задачи: node --test");
  assert.match(lines[at + 1]!, /^- если движок отказал в команде — не сдавайся/);
});

test("с проверкой через check:related: правило называет npm run check:related", () => {
  const check = "cd app && npm run check:related";
  const p = workerPrompt(job(["npm run"]), "h", check);
  assert.match(p, /npx vitest run <файл>\) или npm run check:related; весь набор/);
  assert.match(p, NO_FULL);
  const lines = p.split("\n");
  const at = lines.findIndex((l) => RULE.test(l));
  assert.match(lines[at - 1]!, /нет среди разрешённых: не запускай её вручную/);
});

test("правило добавляет ровно одну строку, остальной текст задания прежний", () => {
  const without = workerPrompt(job([]), "h", "").split("\n");
  const withCheck = workerPrompt(job([]), "h", "git diff --quiet HEAD").split("\n");
  assert.equal(withCheck.length, without.length + 2);
  const rest = withCheck.filter((l) => !RULE.test(l) && !l.startsWith("- проверяй себя командой"));
  assert.deepEqual(rest, without);
});
