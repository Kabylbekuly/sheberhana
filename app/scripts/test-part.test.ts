import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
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

test("planPart: без reportsDir репортёров нет — команды прежние", () => {
  for (const s of planPart({ index: 1, count: 10 })) {
    assert.ok(!s.cmd.some((a) => a.includes("--test-reporter") || a.includes("--reporter=") || a.includes("--outputFile")));
  }
});

test("planPart: с reportsDir node-шаги получают репортёр времён, vitest — json-отчёт", () => {
  const dir = path.join("/tmp", "sheberhana-reports");
  const steps = planPart({ index: 1, count: 10 }, 2, dir);
  const nodeSteps = steps.filter((s) => s.cmd.includes("--test"));
  assert.equal(nodeSteps.length, 3);
  const destPrefix = "--test-reporter-destination=";
  for (const s of nodeSteps) {
    assert.ok(s.cmd.includes("--test-reporter=spec"));
    assert.ok(s.cmd.includes(`${destPrefix}stdout`));
    assert.ok(s.cmd.some((a) => a.startsWith("--test-reporter=") && a.endsWith("test-timings-reporter.ts")));
    const dests = s.cmd.filter((a) => a.startsWith(destPrefix) && a !== `${destPrefix}stdout`);
    assert.equal(dests.length, 1);
    assert.ok(dests[0]!.startsWith(`${destPrefix}${dir}${path.sep}`));
  }
  const web = steps.at(-1)!;
  assert.ok(web.cmd.includes("--reporter=default"));
  assert.ok(web.cmd.includes("--reporter=json"));
  assert.ok(web.cmd.includes(`--outputFile.json=${path.join(dir, "web.json")}`));
});

test("planPart: число потоков идёт в --test-concurrency и --maxWorkers", () => {
  const steps = planPart({ index: 2, count: 10 }, 5, path.join("/tmp", "sheberhana-reports"));
  const nodeSteps = steps.filter((s) => s.cmd.includes("--test"));
  assert.equal(nodeSteps.length, 3);
  assert.ok(nodeSteps.every((s) => s.cmd.includes("--test-concurrency=5")));
  assert.ok(steps.at(-1)!.cmd.includes("--maxWorkers=5"));
});
