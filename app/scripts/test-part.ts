// Часть полного прогона: npm run test:part -- 3/10 (запуск из app/).
// Полный прогон (npm test && npm run typecheck) — все тесты разом, по воркеру на ядро: рядом с агентами он съедает
// память машины. Часть k из N берёт k-ю долю файлов тестов каждой области (--test-shard у node --test, --shard у
// vitest) и гоняет её в WORKERS потоков; typecheck — в первой части. Все N частей вместе — полный прогон.
// Сервис гоняет части по одной с паузами (server/src/runner/merge-checked.ts, full_check_parts).
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { showStep, type Step } from "./check-affected.ts";

/** Сколько тестовых процессов одновременно в части. */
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

/** Команды части: typecheck (только в первой), затем доля тестов каждой области. */
export function planPart(part: Part, workers = WORKERS): Step[] {
  const shard = `${part.index}/${part.count}`;
  const nodeTests = (cwd: string, glob: string): Step => ({
    cwd,
    cmd: ["node", "--test", `--test-concurrency=${workers}`, `--test-shard=${shard}`, glob],
  });
  const steps: Step[] = [];
  if (part.index === 1) {
    steps.push({ cwd: ".", cmd: ["npm", "run", "typecheck"] });
    steps.push({ cwd: ".", cmd: ["node", "scripts/check-rules.ts"] });
  }
  steps.push(
    nodeTests(".", "scripts/*.test.ts"),
    nodeTests("shared", "test/**/*.test.ts"),
    nodeTests("server", "test/**/*.test.ts"),
    { cwd: "web", cmd: ["npx", "vitest", "run", `--shard=${shard}`, `--maxWorkers=${workers}`, "--passWithNoTests"] },
  );
  return steps;
}

function main(): number {
  const part = parsePart(process.argv[2]);
  if ("error" in part) {
    console.error(`test-part: ${part.error}`);
    return 2;
  }
  const appDir = fileURLToPath(new URL("..", import.meta.url));
  console.log(`test-part: часть ${part.index} из ${part.count}, ${WORKERS} потока`);
  for (const s of planPart(part)) {
    console.log(showStep(s));
    const r = spawnSync(s.cmd[0]!, s.cmd.slice(1), { cwd: path.join(appDir, s.cwd), stdio: "inherit" });
    if (r.status !== 0) return r.status ?? 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
