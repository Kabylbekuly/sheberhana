// Быстрые проверки правил репозитория (без запуска сервера):
//  - исходники app/server/src (.ts/.sh) длиннее 500 строк, кроме db/migrations.ts, дают ПРЕДУПРЕЖДЕНИЕ,
//    если выросли сверх базы scripts/line-baseline.json (код выхода 0); `--write-baseline` обновляет базу;
//  - версии четырёх package.json (корень, server, web, shared) совпадают и имеют вид X.Y.Z.
// Запуск из app/: node scripts/check-rules.ts [путь-к-app] [--write-baseline].
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_LINES = 500;
export const EXTENSIONS = new Set([".ts", ".sh"]);
export const EXCLUDED = new Set(["db/migrations.ts"]);
export const VERSION_PACKAGES = ["server/package.json", "web/package.json", "shared/package.json"] as const;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

export type Offender = { rel: string; lines: number };

export interface RulesReport {
  ok: boolean;
  checkedFiles: number;
  version: string;
  errors: string[];
  warnings: string[];
}

export const BASELINE_REL = "scripts/line-baseline.json";
export type Baseline = Record<string, number>;

export function loadBaseline(appDir: string): Baseline {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(appDir, BASELINE_REL), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Baseline = {};
    for (const [k, v] of Object.entries(parsed)) if (typeof v === "number") out[k] = v;
    return out;
  } catch {
    return {};
  }
}

export function writeBaseline(appDir: string, limit = MAX_LINES): Baseline {
  const { offenders } = findLongFiles(path.join(appDir, "server", "src"), limit);
  const base: Baseline = {};
  for (const o of [...offenders].sort((a, b) => a.rel.localeCompare(b.rel))) base[o.rel] = o.lines;
  fs.writeFileSync(path.join(appDir, BASELINE_REL), JSON.stringify(base, null, 2) + "\n");
  return base;
}

/** Файлы длиннее порога, которых нет в базе или которые выросли сверх неё. */
export function growthWarnings(offenders: Offender[], baseline: Baseline, limit: number): string[] {
  return offenders
    .filter((o) => o.lines > (baseline[o.rel] ?? limit))
    .map((o) => {
      const was = baseline[o.rel];
      const tail = was === undefined ? `новый файл длиннее ${limit}` : `было ${was}`;
      return `ПРЕДУПРЕЖДЕНИЕ: app/server/src/${o.rel}: ${o.lines} строк (${tail})`;
    });
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

export function isExcluded(relPath: string): boolean {
  return EXCLUDED.has(relPath.split(path.sep).join("/"));
}

export function findLongFiles(dir: string, limit = MAX_LINES): { checked: number; offenders: Offender[] } {
  if (!fs.existsSync(dir)) return { checked: 0, offenders: [] };
  let checked = 0;
  const offenders: Offender[] = [];
  for (const entry of fs.readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const rel = entry.split(path.sep).join("/");
    if (!EXTENSIONS.has(path.extname(rel))) continue;
    const full = path.join(dir, entry);
    if (!fs.statSync(full).isFile()) continue;
    if (isExcluded(rel)) continue;
    checked += 1;
    const lines = countLines(fs.readFileSync(full, "utf8"));
    if (lines > limit) offenders.push({ rel, lines });
  }
  offenders.sort((a, b) => b.lines - a.lines || a.rel.localeCompare(b.rel));
  return { checked, offenders };
}

export function formatOffenders(offenders: Offender[], limit: number): string {
  const list = offenders.map((o) => `  ${o.rel}: ${o.lines} строк`).join("\n");
  return `Файлы app/server/src длиннее ${limit} строк (${offenders.length}):\n${list}`;
}

function readPkgVersion(file: string): { ok: true; version: string } | { ok: false; error: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    return { ok: false, error: `${file}: не удалось прочитать (${err instanceof Error ? err.message : String(err)})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: `${file}: битый JSON (${err instanceof Error ? err.message : String(err)})` };
  }
  const version = parsed && typeof parsed === "object" && "version" in parsed ? (parsed as { version: unknown }).version : undefined;
  if (typeof version !== "string" || version.trim() === "") {
    return { ok: false, error: `${file}: нет строкового поля version` };
  }
  return { ok: true, version };
}

export function checkVersions(appDir: string): { version: string; errors: string[] } {
  const errors: string[] = [];
  const rootRes = readPkgVersion(path.join(appDir, "package.json"));
  if (!rootRes.ok) return { version: "", errors: [rootRes.error] };
  const root = rootRes.version;
  if (!SEMVER_RE.test(root)) {
    errors.push(`package.json: версия «${root}» не вида X.Y.Z`);
  }
  for (const rel of VERSION_PACKAGES) {
    const res = readPkgVersion(path.join(appDir, rel));
    if (!res.ok) {
      errors.push(res.error);
    } else if (res.version !== root) {
      errors.push(`${rel}: версия ${res.version} расходится с app/package.json (${root})`);
    }
  }
  return { version: root, errors };
}

export function checkRules(appDir: string, limit = MAX_LINES): RulesReport {
  const errors: string[] = [];
  const srcDir = path.join(appDir, "server", "src");
  const { checked, offenders } = findLongFiles(srcDir, limit);
  if (checked === 0) errors.push(`в ${srcDir} не найдено файлов .ts/.sh`);
  const warnings = growthWarnings(offenders, loadBaseline(appDir), limit);

  const versions = checkVersions(appDir);
  errors.push(...versions.errors);

  return { ok: errors.length === 0, checkedFiles: checked, version: versions.version, errors, warnings };
}

function main(args = process.argv.slice(2)): number {
  const positional = args.filter((a) => !a.startsWith("--"));
  const appDir = positional[0] ? path.resolve(positional[0]) : fileURLToPath(new URL("..", import.meta.url));
  if (args.includes("--write-baseline")) {
    const base = writeBaseline(appDir);
    console.log(`check-rules: база длин обновлена (${Object.keys(base).length} файл.)`);
    return 0;
  }
  const report = checkRules(appDir);
  for (const w of report.warnings) console.log(`check-rules: ${w}`);
  if (!report.ok) {
    for (const err of report.errors) console.error(`check-rules: ${err}`);
    return 1;
  }
  console.log(`check-rules: ok (${report.checkedFiles} файл., версия ${report.version})`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
