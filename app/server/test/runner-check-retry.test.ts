import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCheck } from "../src/runner/check.ts";
import { createKeepAwake } from "../src/runner/keep-awake.ts";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { listEvents } from "../src/db/tasks.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";

for (const scenario of ["pass", "fail", "unknown", "typecheck", "typecheck-silent", "timeout", "cancel", "vitest", "tap", "multi-step", "multi-step-fails", "outside"] as const) {
  test(`retry failed files: ${scenario}`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-retry-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, "package.json"), '{"scripts":{"test":"node --test"}}');
    for (const f of ["a.test.ts", "b.test.ts"]) fs.writeFileSync(path.join(dir, f), "");
    const calls: string[] = [];
    const exits: unknown[] = [];
    const ac = new AbortController();
    t.mock.method(cp, "spawn", (_bin: string, args: string[]) => {
      const command = args.at(-1)!;
      calls.push(command);
      const index = calls.length;
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      setTimeout(() => {
        if (index === 1) {
          child.stdout.write(scenario === "vitest" ? ` FAIL  a.test.ts > first\n FAIL  b.test.ts > second\n` :
            scenario === "tap" ? `not ok 1 - first\n  location: '${dir}/a.test.ts:1:1'\nnot ok 2 - second\n  location: '${dir}/b.test.ts:1:1'\n` :
            scenario === "outside" ? "test at /outside/a.test.ts:1:1\n✖ first\n" :
            scenario === "unknown" ? "✖ unknown test" :
            `test at ${dir}/a.test.ts:1:1\n✖ first\ntest at ${dir}/b.test.ts:2:1\n✖ second\ntest at ${dir}/a.test.ts:3:1\n✖ third\n`);
          if (scenario === "typecheck") child.stderr.write("src/a.ts(1,1): error TS2322: wrong type\n");
          if (scenario === "typecheck-silent") child.stderr.write("> typecheck\n> tsc -p .\nKilled\n");
          if (scenario === "cancel") ac.abort();
        }
        child.emit("close", index === 1 || scenario === "fail" || (index === 4 && scenario === "multi-step-fails") ? 1 : 0);
      }, scenario === "timeout" ? 20 : 1);
      return child;
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const multi = scenario.startsWith("multi-step");
    const result = await runCheck(dir, multi ? "npm test && npm run typecheck" : "npm test", {
      keepAwake: createKeepAwake({ platform: "linux" }),
      sandboxExec: "/missing-check-retry-sandbox", allowUnsandboxed: true,
      timeoutMs: scenario === "timeout" ? 5 : 1000, signal: ac.signal,
      onExit: (info) => exits.push(info),
    });
    const passes = ["pass", "vitest", "tap", "multi-step"].includes(scenario);
    assert.equal(result.ok, passes);
    // после удачного отдельного повтора проверка целиком идёт ещё раз: шаги после упавшего (typecheck) не пропускаются
    assert.equal(calls.length, multi || passes ? 4 : scenario === "fail" ? 2 : 1);
    assert.equal(exits.length, 1);
    if (calls.length === 4) assert.equal(calls[3], multi ? "npm test && npm run typecheck" : "npm test");
    if (scenario === "multi-step-fails") assert.match(result.output, /повтор всей проверки не прошёл/);
    if (scenario === "vitest") assert.match(calls[1]!, /vitest run.*a.test.ts.*--maxWorkers=1/);
    if (scenario === "pass") {
      assert.match(calls[1]!, /--test-concurrency=1.*a\.test\.ts/);
      assert.match(calls[2]!, /--test-concurrency=1.*b\.test\.ts/);
      assert.match(result.output, /нестабильные тесты:.*a\.test\.ts.*b\.test\.ts/);
      const db = openDb(":memory:");
      t.after(() => db.close());
      const p = insertProject(db, CreateProjectSchema.parse({ name: "retry", path: dir, check: "npm test" }), "2026-12-07 00:00");
      const board = createBoard({ db, bus: new EventBus() });
      const id = "SPR-1-A-RETRY";
      board.create(p.id, CreateTaskSchema.parse({ id, title: "retry", scope: ["a.ts"], strict_tests: true }));
      board.take(p.id, id, "dev");
      board.update(p.id, id, { body: "## Критерии готовности\n- [x] тест\n\n## Итог\nГотово" });
      await board.done(p.id, id, { review: false, guards: { isClean: async () => true, check: async () => result } });
      assert.deepEqual(listEvents(db, p.id, id).filter((e) => e.text.startsWith("нестабильные тесты:")).map((e) => e.text), [result.output]);
    }
  });
}
