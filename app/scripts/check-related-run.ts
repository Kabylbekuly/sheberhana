// Запуск check:related (вынесен из check-related.ts): подбор плана по изменениям и выполнение шагов.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { changedFromBase, ensureDependencies, showStep } from "./check-affected.ts";
import { readPassCache, testCacheKey, writePassCache } from "./check-related-cache.ts";
import { EXTRA_TEST_RULES, RELATED_BUDGET_MS, diskTree, planRelated, type RelatedPlan, type Tree } from "./check-related.ts";
import {
  estimateMs,
  mergeTimings,
  nodeReporterArgs,
  readNodeReport,
  readTimings,
  readVitestReport,
  vitestReporterArgs,
  workersFor,
  writeTimings,
} from "./test-timings.ts";

/** Хэш lock-файла из метки ensureDependencies; нет метки — пустая строка (кэш не совпадёт). */
function lockHashOf(appDir: string): string {
  try {
    return fs.readFileSync(path.join(appDir, "node_modules/.sheberhana-lock-hash"), "utf8").trim();
  } catch {
    return "";
  }
}

/** CHECK_RELATED_BUDGET_S (секунды, 0 выключает), иначе RELATED_BUDGET_MS. */
function budgetMsFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env.CHECK_RELATED_BUDGET_S?.trim();
  if (raw && /^\d+(\.\d+)?$/.test(raw)) return Number(raw) * 1000;
  return RELATED_BUDGET_MS;
}

export function main(): number {
  const appDir = fileURLToPath(new URL("..", import.meta.url));
  const base = process.argv[2] || "main";
  const workers = workersFor();
  const budgetMs = budgetMsFromEnv(process.env);
  const noCache = process.env.CHECK_RELATED_NO_CACHE === "1";
  const files = changedFromBase(appDir, base);
  const git = (args: string[]) => spawnSync("git", args, { cwd: appDir, encoding: "utf8" }).stdout?.trim() || undefined;
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const top = git(["rev-parse", "--show-toplevel"]);
  const source = common && top ? path.join(path.dirname(common), path.relative(top, appDir)) : null;
  const ensure = (): boolean => {
    try {
      ensureDependencies(appDir, source);
      return true;
    } catch (error) {
      console.error(`check-related: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
  let plan: RelatedPlan;
  let tree: Tree | null = null;
  let lockHash = "";
  let timings = readTimings(appDir);
  let pass = readPassCache(appDir);
  if (files === null) {
    console.log(`check-related: не удалось получить изменения против ${base} — все тесты`);
    if (!ensure()) return 1;
    plan = { reasons: [], steps: [{ cwd: ".", cmd: ["npm", "run", "typecheck"] }, { cwd: ".", cmd: ["npm", "test"] }] };
  } else {
    if (files.some((f) => f.trim().startsWith("app/")) && !ensure()) return 1;
    const disk = diskTree(appDir);
    const texts = new Map<string, string>();
    tree = {
      list: disk.list,
      exists: disk.exists,
      read: (f) => {
        let text = texts.get(f);
        if (text === undefined) {
          text = disk.read(f);
          texts.set(f, text);
        }
        return text;
      },
    };
    lockHash = lockHashOf(appDir);
    timings = readTimings(appDir);
    pass = noCache ? { version: 1, tests: {} } : readPassCache(appDir);
    const cached = noCache ? undefined : (t: string) => pass.tests[t] === testCacheKey(tree!, t, lockHash);
    plan = planRelated(files, tree, workers, "app/", EXTRA_TEST_RULES, { timings, budgetMs, cached, skipNested: process.env.SHEBERHANA_SANDBOXED === "1" && process.env.SHEBER_RUN_NESTED !== "1" });
    const estimate = estimateMs((plan.tests ?? []).flatMap((m) => m.tests), timings, workers);
    console.log("check-related:");
    console.log(`  потоков: ${workers}`);
    console.log(`  бюджет: ${budgetMs > 0 ? `${budgetMs / 1000} с` : "выключен"}, оценка тестов: ~${Math.round(estimate / 1000)} с`);
    for (const r of plan.reasons) console.log(`  - ${r}`);
  }
  for (let i = 0; i < plan.steps.length; i++) {
    const s = plan.steps[i]!;
    const meta = plan.tests?.find((m) => m.step === i);
    const cmd = [...s.cmd];
    let report: string | null = null;
    if (meta) {
      report = path.join(appDir, "node_modules/.cache/sheberhana", `report-${i}.json`);
      try {
        fs.mkdirSync(path.dirname(report), { recursive: true });
        fs.rmSync(report, { force: true });
      } catch {
        report = null;
      }
      if (report) cmd.push(...(meta.kind === "node" ? nodeReporterArgs(report) : vitestReporterArgs(report)));
    }
    console.log(showStep(s));
    const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd: path.join(appDir, s.cwd), stdio: "inherit" });
    if (meta && report && tree) {
      try {
        const fresh = meta.kind === "node" ? readNodeReport(report, s.cwd === "." ? "" : s.cwd, appDir) : readVitestReport(report, appDir);
        timings = mergeTimings(timings, fresh);
        writeTimings(appDir, timings);
      } catch (error) {
        console.error(`check-related: не удалось записать времена тестов: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (r.status === 0 && !noCache && meta.cacheable.length > 0) {
        try {
          for (const t of meta.cacheable) pass.tests[t] = testCacheKey(tree, t, lockHash);
          writePassCache(appDir, pass);
        } catch (error) {
          console.error(`check-related: не удалось записать кэш тестов: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    if (r.status !== 0) return r.status ?? 1;
  }
  return 0;
}
