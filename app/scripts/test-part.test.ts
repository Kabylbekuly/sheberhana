import { test } from "node:test";
import assert from "node:assert/strict";
import { showStep } from "./check-affected.ts";
import { MAX_PARTS, parsePart, planPart } from "./test-part.ts";

test("parsePart: k/N в пределах; мусор, ноль и выход за число частей — ошибка", () => {
  assert.deepEqual(parsePart("3/10"), { index: 3, count: 10 });
  assert.deepEqual(parsePart(" 1/1 "), { index: 1, count: 1 });
  assert.deepEqual(parsePart(`${MAX_PARTS}/${MAX_PARTS}`), { index: MAX_PARTS, count: MAX_PARTS });
  for (const bad of [undefined, "", "3", "3/", "/10", "a/10", "0/10", "11/10", "1/0", `1/${MAX_PARTS + 1}`, "-1/10", "1.5/10"]) {
    assert.ok("error" in parsePart(bad), `«${bad}» должно быть ошибкой`);
  }
});

test("planPart: первая часть — typecheck, check-rules и доли всех областей; остальные — без них", () => {
  assert.deepEqual(planPart({ index: 1, count: 10 }).map(showStep), [
    "$ npm run typecheck",
    "$ node scripts/check-rules.ts",
    "$ node --test --test-concurrency=2 --test-shard=1/10 scripts/*.test.ts",
    "$ (cd shared && node --test --test-concurrency=2 --test-shard=1/10 test/**/*.test.ts)",
    "$ (cd server && node --test --test-concurrency=2 --test-shard=1/10 test/**/*.test.ts)",
    "$ (cd web && npx vitest run --shard=1/10 --maxWorkers=2 --passWithNoTests)",
  ]);
  const later = planPart({ index: 7, count: 10 }, 3).map(showStep);
  assert.equal(later.length, 4);
  assert.ok(later.every((s) => !s.includes("typecheck") && !s.includes("check-rules")));
  assert.ok(later.every((s) => s.includes("7/10")));
  assert.ok(later.every((s) => s.includes("=3")));
});
