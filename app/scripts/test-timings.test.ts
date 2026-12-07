import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import timingsReporter from "./test-timings-reporter.ts";
import {
  DEFAULT_TEST_MS,
  TIMINGS_FILE,
  estimateMs,
  main,
  mergeTimings,
  nodeReporterArgs,
  readNodeReport,
  readTimings,
  readVitestReport,
  topSlow,
  vitestReporterArgs,
  workersFor,
  writeTimings,
  type TimingsStore,
} from "./test-timings.ts";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "timings-"));
}

const store: TimingsStore = {
  version: 1,
  files: { "a.test.ts": { ms: 1000, at: "x" }, "b.test.ts": { ms: 5000, at: "x" }, "c.test.ts": { ms: 200, at: "x" } },
};

test("workersFor: по ядрам и CHECK_WORKERS", () => {
  assert.equal(workersFor(1, {}), 2);
  assert.equal(workersFor(8, {}), 2);
  assert.equal(workersFor(16, {}), 4);
  assert.equal(workersFor(16, { CHECK_WORKERS: "3" }), 3);
  for (const bad of ["abc", "0", "-2", "1.5", "", "9".repeat(400), "9007199254740993"]) assert.equal(workersFor(16, { CHECK_WORKERS: bad }), 4, bad);
});

test("репортёр суммирует pass/fail верхнего уровня, не считает вложенные события дважды", async () => {
  async function* events() {
    yield { type: "test:pass", data: { file: "/app/a.test.ts", nesting: 0, details: { duration_ms: 12 } } };
    yield { type: "test:pass", data: { file: "/app/a.test.ts", nesting: 1, details: { duration_ms: 8 } } };
    yield { type: "test:fail", data: { file: "/app/a.test.ts", nesting: 0, details: { duration_ms: 3 } } };
    yield { type: "test:start", data: { file: "/app/a.test.ts", nesting: 0 } };
  }
  let output = "";
  for await (const chunk of timingsReporter(events())) output += chunk;
  assert.deepEqual(JSON.parse(output), { "/app/a.test.ts": 15 });
});

test("estimateMs: с записями и без", () => {
  assert.equal(estimateMs(["a.test.ts", "b.test.ts"], store, 2), 3000);
  assert.equal(estimateMs(["new.test.ts"], store, 1), DEFAULT_TEST_MS);
  assert.equal(estimateMs(["a.test.ts", "new.test.ts"], store, 2), (1000 + DEFAULT_TEST_MS) / 2);
  assert.equal(estimateMs([], store, 2), 0);
});

test("mergeTimings: новые перекрывают, старые остаются", () => {
  const now = new Date("2026-12-07T10:00:00Z");
  const m = mergeTimings(store, { "a.test.ts": 42, "d.test.ts": 7 }, now);
  assert.equal(m.files["a.test.ts"].ms, 42);
  assert.equal(m.files["a.test.ts"].at, now.toISOString());
  assert.equal(m.files["d.test.ts"].ms, 7);
  assert.equal(m.files["b.test.ts"].ms, 5000);
  assert.equal(store.files["a.test.ts"].ms, 1000);
});

test("topSlow: по убыванию, не больше n", () => {
  assert.deepEqual(topSlow(store, 2), [
    { file: "b.test.ts", ms: 5000 },
    { file: "a.test.ts", ms: 1000 },
  ]);
  assert.equal(topSlow(store, 0).length, 0);
});

test("хранилище: запись и чтение, битый и отсутствующий файл", () => {
  const dir = tmp();
  assert.deepEqual(readTimings(dir), { version: 1, files: {} });
  writeTimings(dir, store);
  assert.deepEqual(readTimings(dir), store);
  fs.writeFileSync(path.join(dir, TIMINGS_FILE), "{не json");
  assert.deepEqual(readTimings(dir), { version: 1, files: {} });
  fs.writeFileSync(path.join(dir, TIMINGS_FILE), JSON.stringify({ version: 2, files: {} }));
  assert.deepEqual(readTimings(dir), { version: 1, files: {} });
});

test("readVitestReport: время из startTime/endTime, путь от app/", () => {
  const dir = tmp();
  const dest = path.join(dir, "v.json");
  fs.writeFileSync(dest, JSON.stringify({ testResults: [{ name: path.join(dir, "web/src/x.test.tsx"), startTime: 100, endTime: 350 }] }));
  assert.deepEqual(readVitestReport(dest, dir), { "web/src/x.test.tsx": 250 });
  assert.deepEqual(readVitestReport(path.join(dir, "нет.json"), dir), {});
  assert.deepEqual(vitestReporterArgs("o.json"), ["--reporter=default", "--reporter=json", "--outputFile.json=o.json"]);
});

test("настоящий node --test с репортёром: оба файла в отчёте, ms > 0", () => {
  const dir = tmp();
  const sub = path.join(dir, "server");
  fs.mkdirSync(sub);
  const body = `import test from "node:test";\ntest("t", async () => { await new Promise((r) => setTimeout(r, 30)); });\n`;
  fs.writeFileSync(path.join(sub, "one.test.ts"), body);
  fs.writeFileSync(path.join(sub, "two.test.ts"), body);
  const dest = path.join(dir, "report.json");
  // Из внешнего node --test приходит NODE_TEST_CONTEXT: даже пустой, он делает запуск «вложенным» и файлы пропускаются.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ["--test", ...nodeReporterArgs(dest), "one.test.ts", "two.test.ts"], {
    cwd: sub,
    encoding: "utf8",
    env,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const report = readNodeReport(dest, "server", dir);
  const raw = fs.existsSync(dest) ? fs.readFileSync(dest, "utf8") : "(файла нет)";
  assert.deepEqual(Object.keys(report).sort(), ["server/one.test.ts", "server/two.test.ts"], `сырой отчёт: ${raw}\n${r.stdout}${r.stderr}`);
  for (const ms of Object.values(report)) assert.ok(ms > 0);
});

test("CLI: пустое хранилище — код 0, с данными — строки «секунды  путь»", () => {
  const dir = tmp();
  const lines: string[] = [];
  const orig = console.log;
  console.log = (s: string) => void lines.push(s);
  try {
    assert.equal(main([], dir), 0);
    assert.equal(lines.length, 1);
    writeTimings(dir, store);
    lines.length = 0;
    assert.equal(main(["--top", "2"], dir), 0);
  } finally {
    console.log = orig;
  }
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\s*5\.0  b\.test\.ts$/);
});
