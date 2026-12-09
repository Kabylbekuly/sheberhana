// Часть полного прогона: npm run test:part -- 3/10 (запуск из app/).
// Полный прогон (npm test && npm run typecheck) — все тесты разом, по воркеру на ядро: рядом с агентами он съедает
// память машины. Часть k из N берёт k-ю долю файлов тестов каждой области (--test-shard у node --test, --shard у
// vitest) и гоняет её в несколько потоков (workersFor(): CHECK_WORKERS или по ядрам); typecheck — в первой части.
// Все N частей вместе — полный прогон. Каждый шаг с тестами оставляет времена файлов в TIMINGS_FILE
// (репортёры node и vitest пишут во временную папку, после шага они сливаются в хранилище).
// Сервис гоняет части по одной с паузами (server/src/runner/merge-checked.ts, full_check_parts).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { showStep, type Step } from "./check-affected.ts";
import {
  mergeTimings,
  nodeReporterArgs,
  readNodeReport,
  readTimings,
  readVitestReport,
  vitestReporterArgs,
  workersFor,
  writeTimings,
} from "./test-timings.ts";

/** Потоков по умолчанию в planPart; main() берёт число из workersFor(). */
export const WORKERS = 2;
/** Больше частей не бывает: доля в один-два файла уже ничего не экономит. */
export const MAX_PARTS = 50;

export interface Part {
  index: number;
  count: number;
}

/** «3/10» → { index: 3, count: 10 }; номер от 1 до числа частей, частей от 1 до MAX_PARTS. */
export function parsePart(arg: string | undefined): Part | { error: string } {
  const m = /^(\d+)\/(\d+)$/.exec((arg ?? "").trim());
  if (!m) return { error: `часть задаётся как k/N, например 3/10; получено «${arg ?? ""}»` };
  const index = Number(m[1]);
  const count = Number(m[2]);
  if (count < 1 || count > MAX_PARTS) return { error: `частей от 1 до ${MAX_PARTS}; получено ${count}` };
  if (index < 1 || index > count) return { error: `номер части от 1 до ${count}; получено ${index}` };
  return { index, count };
}

/**
 * Команды части: typecheck (только в первой), затем доля тестов каждой области.
 * reportsDir — папка для файлов отчётов о временах: с ней node-шаги получают nodeReporterArgs,
 * vitest — vitestReporterArgs; без неё — прежние команды без репортёров.
 */
export function planPart(part: Part, workers = WORKERS, reportsDir?: string): Step[] {
  const shard = `${part.index}/${part.count}`;
  const nodeTests = (cwd: string, glob: string, report: string): Step => ({
    cwd,
    cmd: [
      "node",
      "--test",
      `--test-concurrency=${workers}`,
      `--test-shard=${shard}`,
      ...(reportsDir ? nodeReporterArgs(path.join(reportsDir, report)) : []),
      glob,
    ],
  });
  const steps: Step[] = [];
  if (part.index === 1) {
    steps.push({ cwd: ".", cmd: ["npm", "run", "typecheck"] });
    steps.push({ cwd: ".", cmd: ["node", "scripts/check-rules.ts"] });
  }
  steps.push(
    nodeTests(".", "scripts/*.test.ts", "scripts.json"),
    nodeTests("shared", "test/**/*.test.ts", "shared.json"),
    nodeTests("server", "test/**/*.test.ts", "server.json"),
    {
      cwd: "web",
      cmd: [
        "npx",
        "vitest",
        "run",
        `--shard=${shard}`,
        `--maxWorkers=${workers}`,
        ...(reportsDir ? vitestReporterArgs(path.join(reportsDir, "web.json")) : []),
        "--passWithNoTests",
      ],
    },
  );
  return steps;
}

/** Отчёт шага: куда пишет репортёр времён и какого он вида; без репортёров — null. */
function stepReport(s: Step): { kind: "node" | "vitest"; dest: string } | null {
  const nodeDest = "--test-reporter-destination=";
  const dest = s.cmd.find((a) => a.startsWith(nodeDest) && a !== `${nodeDest}stdout`);
  if (dest) return { kind: "node", dest: dest.slice(nodeDest.length) };
  const vitestDest = "--outputFile.json=";
  const out = s.cmd.find((a) => a.startsWith(vitestDest));
  return out ? { kind: "vitest", dest: out.slice(vitestDest.length) } : null;
}

/** Времена шага — в хранилище; ошибка чтения или записи код возврата не меняет. */
function saveTimings(s: Step, appDir: string): void {
  const report = stepReport(s);
  if (!report) return;
  try {
    const fresh = report.kind === "node" ? readNodeReport(report.dest, s.cwd, appDir) : readVitestReport(report.dest, appDir);
    writeTimings(appDir, mergeTimings(readTimings(appDir), fresh));
  } catch {
    // хранилище времён — побочный результат, прогон из-за него не падает
  }
}

function main(): number {
  const part = parsePart(process.argv[2]);
  if ("error" in part) {
    console.error(`test-part: ${part.error}`);
    return 2;
  }
  const appDir = fileURLToPath(new URL("..", import.meta.url));
  const workers = workersFor();
  console.log(`test-part: часть ${part.index} из ${part.count}, ${workers} потока`);
  const reportsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-test-part-"));
  try {
    for (const s of planPart(part, workers, reportsDir)) {
      console.log(showStep(s));
      const r = spawnSync(s.cmd[0]!, s.cmd.slice(1), { cwd: path.join(appDir, s.cwd), stdio: "inherit" });
      saveTimings(s, appDir);
      if (r.status !== 0) return r.status ?? 1;
    }
  } finally {
    fs.rmSync(reportsDir, { recursive: true, force: true });
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
