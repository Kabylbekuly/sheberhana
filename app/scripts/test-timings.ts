// Времена файлов тестов: хранилище в node_modules/.cache, оценка времени, число потоков по ядрам.
// CLI: node scripts/test-timings.ts [--top N] — самые медленные файлы из хранилища.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface TimingsStore {
  version: 1;
  files: Record<string, { ms: number; at: string }>;
}

/** Путь хранилища от app/. */
export const TIMINGS_FILE = "node_modules/.cache/sheberhana/test-timings.json";
/** Время файла без записи в хранилище. */
export const DEFAULT_TEST_MS = 3000;

const REPORTER = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-timings-reporter.ts");

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function emptyStore(): TimingsStore {
  return { version: 1, files: {} };
}

/** Нет файла или он битый — пустое хранилище. */
export function readTimings(appDir: string): TimingsStore {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(appDir, TIMINGS_FILE), "utf8")) as Partial<TimingsStore> | null;
    if (!raw || raw.version !== 1 || typeof raw.files !== "object" || raw.files === null) return emptyStore();
    const files: TimingsStore["files"] = {};
    for (const [k, v] of Object.entries(raw.files)) {
      if (v && typeof v.ms === "number" && Number.isFinite(v.ms) && typeof v.at === "string") files[k] = { ms: v.ms, at: v.at };
    }
    return { version: 1, files };
  } catch {
    return emptyStore();
  }
}

/** Атомарная запись: временный файл и rename. */
export function writeTimings(appDir: string, store: TimingsStore): void {
  const dest = path.join(appDir, TIMINGS_FILE);
  const tmp = `${dest}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(store));
  fs.renameSync(tmp, dest);
}

/** Новые времена перекрывают старые; остальные записи остаются. */
export function mergeTimings(store: TimingsStore, fresh: Record<string, number>, now: Date = new Date()): TimingsStore {
  const files = { ...store.files };
  const at = now.toISOString();
  for (const [file, ms] of Object.entries(fresh)) {
    if (Number.isFinite(ms) && ms >= 0) files[file] = { ms, at };
  }
  return { version: 1, files };
}

/** Сумма времён файлов (нет записи — DEFAULT_TEST_MS), делённая на число потоков. */
export function estimateMs(files: string[], store: TimingsStore, workers: number): number {
  const total = files.reduce((sum, f) => sum + (store.files[f]?.ms ?? DEFAULT_TEST_MS), 0);
  return total / Math.max(1, workers);
}

export function topSlow(store: TimingsStore, n: number): { file: string; ms: number }[] {
  return Object.entries(store.files)
    .map(([file, v]) => ({ file, ms: v.ms }))
    .sort((a, b) => b.ms - a.ms || a.file.localeCompare(b.file))
    .slice(0, Math.max(0, n));
}

/** CHECK_WORKERS (целое ≥ 1), иначе max(2, ядра / 4): на машине до 4 быстрых проверок разом. */
export function workersFor(cpus: number = os.availableParallelism(), env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CHECK_WORKERS?.trim();
  if (raw && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) && Number(raw) >= 1) return Number(raw);
  return Math.max(2, Math.floor(cpus / 4));
}

export function nodeReporterArgs(dest: string): string[] {
  return [
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    `--test-reporter=${REPORTER}`,
    `--test-reporter-destination=${dest}`,
  ];
}

export function vitestReporterArgs(dest: string): string[] {
  return ["--reporter=default", "--reporter=json", `--outputFile.json=${dest}`];
}

/** Путь от app/ со слешами; app/ берём и как есть, и по realpath (на macOS /var — ссылка на /private/var). */
function toAppRelative(abs: string, base: string): string {
  let real = base;
  try {
    real = fs.realpathSync(base);
  } catch {
    // папки нет — остаётся как есть
  }
  const direct = path.relative(base, abs);
  const viaReal = path.relative(real, abs);
  const best = direct.startsWith("..") && !viaReal.startsWith("..") ? viaReal : direct;
  return best.split(path.sep).join("/");
}

function readJson(dest: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(dest, "utf8"));
  } catch {
    return null;
  }
}

/** Отчёт репортёра node → пути от app/. Абсолютные считаются от appDir, относительные — от cwdFromApp (папка запуска от app/, "" или "server"). */
export function readNodeReport(dest: string, cwdFromApp: string, appDir: string = APP_DIR): Record<string, number> {
  const raw = readJson(dest);
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [file, ms] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof ms !== "number" || !Number.isFinite(ms)) continue;
    const abs = path.isAbsolute(file) ? file : path.resolve(appDir, cwdFromApp, file);
    out[toAppRelative(abs, appDir)] = ms;
  }
  return out;
}

/** Отчёт vitest (JSON): testResults[] с name, startTime, endTime → мс по файлам, пути от appDir. */
export function readVitestReport(dest: string, appDir: string): Record<string, number> {
  const raw = readJson(dest) as { testResults?: { name?: string; startTime?: number; endTime?: number }[] } | null;
  const out: Record<string, number> = {};
  for (const r of raw?.testResults ?? []) {
    if (typeof r.name !== "string" || typeof r.startTime !== "number" || typeof r.endTime !== "number") continue;
    out[toAppRelative(r.name, appDir)] = Math.max(0, r.endTime - r.startTime);
  }
  return out;
}

export function main(argv: string[] = process.argv.slice(2), appDir: string = APP_DIR): number {
  let n = 30;
  const i = argv.indexOf("--top");
  if (i >= 0) {
    const v = Number(argv[i + 1]);
    if (!Number.isInteger(v) || v < 1) {
      console.error("--top принимает целое число от 1");
      return 1;
    }
    n = v;
  }
  const rows = topSlow(readTimings(appDir), n);
  if (rows.length === 0) {
    console.log("Времён тестов пока нет: они появятся после прогона тестов через проверку.");
    return 0;
  }
  for (const r of rows) console.log(`${(r.ms / 1000).toFixed(1).padStart(7)}  ${r.file}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
