// Проверка задачи: typecheck, правила (scripts/check-rules.ts) и только тесты рядом с её изменениями. Запуск из app/: npm run check:related [основная-ветка].
// Полный прогон идёт отдельно, частями (scripts/test-part.ts); здесь — быстрый фильтр, который ловит поломку до слияния.
// Подбор по изменённым файлам (git diff от merge-base с основной плюс незакоммиченное):
//  - app/server, app/shared, app/scripts — тесты, которые импортируют изменённый файл напрямую или через один файл,
//    тесты с тем же именем (merge-queue.ts → merge-queue*.test.ts), сам изменённый тест; при правке исходников
//    сервера — ещё тесты, читающие исходники файлами (длина файлов, потолки строк); плюс явные правила EXTRA_TEST_RULES
//    для сквозных тестов за пределами глубины импортов;
//  - app/web — тесты той же папки: pages/<экран>/, components/<часть>/, i18n/ и т. п. Граф импортов на сайте не
//    помогает: все страницы подключены в общие маршруты, и правка любой тянет все тесты. Файлы в корне src/ — тесты
//    корня src/; помощники тестов (src/test/) и настройки сайта (vite.config.ts, tsconfig) — все тесты сайта;
//  - package.json, package-lock.json, tsconfig в корне app/ — все тесты (npm test).
// Тесты идут в WORKERS потоков; первая упавшая команда останавливает прогон с её кодом.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { changedFromBase, ensureDependencies, showStep, type Step } from "./check-affected.ts";

export const WORKERS = 2;
/** Файл, который напрямую импортируют больше стольких тестов, — общий узел (app.ts, index.ts). */
export const HUB_TESTS = 30;

/**
 * Порог узла: если у изменённого файла больше стольких зависимых тестов (импорт на глубину 2 плюс то же имя),
 * берём только ближних — прямых импортёров и тесты с тем же именем (плюс EXTRA_TEST_RULES); остальное — полный прогон / CI.
 * Узлы вроде db/index.ts тянут сотни тестов, а правка одной строки не стоит минут прогона под нагрузкой.
 */
export const HUB_CAP = 40;

/** Узловой файл, для которого подбор урезан до ближних тестов. */
export interface HubNote {
  file: string;
  /** Ближние тесты узла (до добавления правил EXTRA_TEST_RULES). */
  near: string[];
  /** Сколько тестов зависело бы от узла без урезания. */
  total: number;
}

export interface ExtraTestRule {
  /** Маска изменённого файла (путь от app/, поддерживаются *, ** и ?). */
  when: string;
  /** Маска тестов (путь от app/, поддерживаются *, ** и ?), добавляемых при совпадении. */
  tests: string;
}

/**
 * Явные правила «маска изменённых файлов → маска тестов» для сквозных тестов, которые
 * подключают целевые модули через 3–4 файла или общий узел (HUB_TESTS), поэтому подбор по
 * импортам на глубину 2 до них не доходит (например, scenarios-*.test.ts идут через
 * worker.ts → pool.ts → api/app.ts → test/helpers/scenario.ts). Новые связи дописываются строкой.
 */
export const EXTRA_TEST_RULES: readonly ExtraTestRule[] = [
  { when: "server/src/runner/**", tests: "server/test/scenarios-*.test.ts" },
  { when: "server/src/api/app.ts", tests: "server/test/scenarios-*.test.ts" },
  { when: "server/test/helpers/scenario*.ts", tests: "server/test/scenarios-*.test.ts" },
];

/** Что видно из файлов app/: список файлов области и чтение текста (в тестах — подмена). */
export interface Tree {
  /** Все файлы под каталогом app/<dir>, пути от app/. */
  list(dir: string): string[];
  read(file: string): string;
  exists(file: string): boolean;
}

export interface RelatedPlan {
  reasons: string[];
  steps: Step[];
}

const IMPORT_RE = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["'`]([^"'`]+)["'`]/g;
const SCANNER_RE = /["'`]\.\.\/src(\/[^"'`]*)?["'`]|["'`]\.\.["'`]\s*,\s*["'`]src["'`]/;
const isTest = (f: string) => /\.test\.tsx?$/.test(f);
const stem = (f: string) => path.posix.basename(f).replace(/(\.test)?\.tsx?$/, "");

/** Преобразует простую glob-маску (*, **, ?) в регулярное выражение для POSIX-путей. */
function globToRegExp(pattern: string): RegExp {
  let re = "^";
  for (let i = 0; i < pattern.length; ) {
    if (pattern.startsWith("**/", i)) {
      re += "(?:.*/)?";
      i += 3;
    } else if (pattern.startsWith("**", i)) {
      re += ".*";
      i += 2;
    } else if (pattern[i] === "*") {
      re += "[^/]*";
      i += 1;
    } else if (pattern[i] === "?") {
      re += "[^/]";
      i += 1;
    } else {
      re += pattern[i]!.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp(`${re}$`);
}

/** Разворачивает маску тестов (путь от app/) в отсортированный список существующих тестовых файлов. */
export function expandTestGlob(pattern: string, tree: Tree): string[] {
  const parts = pattern.split("/");
  const wild = parts.findIndex((p) => p.includes("*") || p.includes("?"));
  const dir = (wild === -1 ? parts.slice(0, -1) : parts.slice(0, wild)).join("/");
  if (!dir) return [];
  const re = globToRegExp(pattern);
  return tree
    .list(dir)
    .filter((f) => isTest(f) && re.test(f) && tree.exists(f))
    .sort();
}

function matchedExtraTests(files: string[], tree: Tree, rules: readonly ExtraTestRule[]): string[] {
  const picked = new Set<string>();
  for (const rule of rules) {
    const whenRe = globToRegExp(rule.when);
    if (!files.some((f) => whenRe.test(f))) continue;
    for (const t of expandTestGlob(rule.tests, tree)) picked.add(t);
  }
  return [...picked].sort();
}

/** Относительные импорты файла, приведённые к путям от app/. */
function importsOf(file: string, text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(IMPORT_RE)) {
    const spec = m[1]!;
    if (!spec.startsWith(".")) continue;
    out.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)));
  }
  return out;
}

/** Тест читает исходники файлами (не импортом): строка "../src/…" или "..", "src" вне импортов. */
function isScanner(text: string): boolean {
  return text
    .split("\n")
    .filter((l) => !/^\s*import\s|^\s*\}\s*from\s|\bimport\s*\(/.test(l))
    .some((l) => SCANNER_RE.test(l));
}

/** Тесты области (node --test) рядом с изменёнными файлами: импорт на глубину 2, то же имя, сам тест. */
function nodeRelated(
  tree: Tree,
  area: string,
  testDir: string,
  changed: string[],
  scanners: boolean,
  hubCap = HUB_CAP,
): { tests: string[]; hubs: HubNote[] } {
  const hubs: HubNote[] = [];
  const files = tree.list(area).filter((f) => /\.tsx?$/.test(f));
  const importers = new Map<string, string[]>();
  for (const f of files) {
    for (const target of importsOf(f, tree.read(f))) importers.set(target, [...(importers.get(target) ?? []), f]);
  }
  const inTests = (f: string) => f.startsWith(testDir) && isTest(f);
  // узел вроде api/app.ts или index.ts импортируют сотни тестов: «через один файл» через него не идём, иначе правка
  // любого модуля, который он подключает, тянет почти все тесты
  const isHub = (f: string) => (importers.get(f) ?? []).filter(inTests).length > HUB_TESTS;
  const tests = new Set<string>();
  const testFiles = files.filter(inTests);
  for (const c of changed) {
    if (inTests(c) && tree.exists(c)) tests.add(c);
    const direct = new Set((importers.get(c) ?? []).filter(inTests));
    const near = new Set(importers.get(c) ?? []);
    for (const n of [...near]) if (!isHub(n)) for (const m of importers.get(n) ?? []) near.add(m);
    const mine = new Set([...near].filter(inTests));
    // то же имя: merge-queue.ts → merge-queue.test.ts, runner-merge-queue.test.ts; короткие имена (db, ws) не берём
    const name = stem(c);
    const same = new Set<string>();
    if (!isTest(c) && name !== "index" && name.length >= 4) for (const t of testFiles) if (stem(t).includes(name)) same.add(t);
    const all = new Set([...mine, ...same]);
    if (all.size > hubCap) {
      const closest = [...new Set([...direct, ...same])].sort();
      hubs.push({ file: c, near: closest, total: all.size });
      for (const t of closest) tests.add(t);
    } else {
      for (const t of all) tests.add(t);
    }
  }
  if (scanners && changed.some((c) => c.startsWith(`${area}/src/`))) {
    for (const t of testFiles) if (isScanner(tree.read(t))) tests.add(t);
  }
  return { tests: [...tests].sort(), hubs };
}

/** Папка «рядом» для файла сайта: pages/<экран>/, components/<часть>/ и т. п.; корень src/ — null. */
function webUnit(file: string): string | null {
  const parts = file.split("/"); // web/src/<a>/<b>/…
  if (parts.length <= 3) return null;
  if ((parts[2] === "pages" || parts[2] === "components") && parts.length > 4) return parts.slice(0, 4).join("/") + "/";
  return parts.slice(0, 3).join("/") + "/";
}

function webRelated(tree: Tree, changed: string[]): { all: boolean; tests: string[] } {
  const tests = tree.list("web/src").filter(isTest);
  // помощники тестов и настройки сборки (vite.config.ts, tsconfig, package.json сайта) касаются всех тестов
  const everywhere = (c: string) => c.startsWith("web/src/test/") || (!c.startsWith("web/src/") && /\.(ts|json)$/.test(c));
  if (changed.some(everywhere)) return { all: true, tests };
  const picked = new Set<string>();
  for (const c of changed) {
    if (!c.startsWith("web/src/")) continue;
    if (isTest(c) && tree.exists(c)) picked.add(c);
    const unit = webUnit(c);
    for (const t of tests) {
      if (unit ? t.startsWith(unit) : t.split("/").length === 3) picked.add(t);
    }
  }
  return { all: false, tests: [...picked].sort() };
}

const nodeStep = (cwd: string, tests: string[], workers: number): Step => ({
  cwd,
  cmd: ["node", "--test", `--test-concurrency=${workers}`, ...tests.map((t) => t.slice(cwd === "." ? 0 : cwd.length + 1))],
});

/** Подбор команд по списку изменённых файлов от корня репозитория (git diff --name-only). */
export function planRelated(
  changed: string[],
  tree: Tree,
  workers = WORKERS,
  prefix = "app/",
  rules: readonly ExtraTestRule[] = EXTRA_TEST_RULES,
): RelatedPlan {
  const files = [...new Set(changed.map((f) => f.trim()).filter((f) => f.startsWith(prefix)))].map((f) => f.slice(prefix.length));
  if (files.length === 0) return { reasons: ["изменений в app/ нет — проверять нечего"], steps: [] };
  const reasons: string[] = [];
  const steps: Step[] = [{ cwd: ".", cmd: ["npm", "run", "typecheck"] }];
  const root = files.filter((f) => !f.includes("/") && (f === "package.json" || f === "package-lock.json" || f.startsWith("tsconfig")));
  if (root.length > 0) {
    reasons.push(`${root.join(", ")} — зависимости или настройки всех областей: все тесты`);
    steps.push({ cwd: ".", cmd: ["npm", "test"] });
    return { reasons: ["typecheck всех областей", ...reasons], steps };
  }
  steps.push({ cwd: ".", cmd: ["node", "scripts/check-rules.ts"] });
  const extra = matchedExtraTests(files, tree, rules);
  // область, каталог её тестов, откуда запускать, искать ли тесты, читающие исходники
  const areas: [string, string, string, boolean][] = [
    ["shared", "shared/test/", "shared", false],
    ["server", "server/test/", "server", true],
    ["scripts", "scripts/", ".", false],
  ];
  for (const [area, testDir, cwd, scanners] of areas) {
    const mine = files.filter((f) => f.startsWith(`${area}/`));
    const areaExtra = extra.filter((t) => t.startsWith(testDir));
    if (mine.length === 0 && areaExtra.length === 0) continue;
    const related = mine.length > 0 ? nodeRelated(tree, area, testDir, mine, scanners) : { tests: [], hubs: [] };
    const tests = [...new Set([...related.tests, ...areaExtra])].sort();
    reasons.push(mine.length > 0 ? `app/${area} (${mine.length} файл.) — тестов рядом: ${tests.length}` : `app/${area} — по правилам: ${tests.length}`);
    for (const h of related.hubs) {
      const taken = new Set([...h.near, ...areaExtra]).size;
      reasons.push(`узел ${prefix}${h.file}: взято ${taken} из ${h.total} тестов, остальное — полный прогон / CI`);
    }
    if (tests.length > 0) steps.push(nodeStep(cwd, tests, workers));
  }
  const web = files.filter((f) => f.startsWith("web/"));
  const webExtra = extra.filter((t) => t.startsWith("web/src/"));
  if (web.length > 0 || webExtra.length > 0) {
    const r = web.length > 0 ? webRelated(tree, web) : { all: false, tests: [] };
    const tests = r.all ? r.tests : [...new Set([...r.tests, ...webExtra])].sort();
    reasons.push(r.all ? "помощники тестов или настройки сайта — все тесты сайта" : `app/web (${web.length} файл.) — тестов в тех же папках: ${tests.length}`);
    if (r.all) steps.push({ cwd: "web", cmd: ["npx", "vitest", "run", `--maxWorkers=${workers}`] });
    else if (tests.length > 0) steps.push({ cwd: "web", cmd: ["npx", "vitest", "run", `--maxWorkers=${workers}`, ...tests.map((t) => t.slice("web/".length))] });
  }
  return { reasons: ["typecheck всех областей и check-rules — есть изменения в app/", ...reasons], steps };
}

/** Файлы под app/<dir> (без node_modules и dist), пути от app/. */
export function diskTree(appDir: string): Tree {
  const walk = (rel: string): string[] => {
    const abs = path.join(appDir, rel);
    if (!fs.existsSync(abs)) return [];
    return fs.readdirSync(abs, { withFileTypes: true }).flatMap((e) => {
      if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) return [];
      const p = `${rel}/${e.name}`;
      return e.isDirectory() ? walk(p) : [p];
    });
  };
  return {
    list: walk,
    read: (f) => fs.readFileSync(path.join(appDir, f), "utf8"),
    exists: (f) => fs.existsSync(path.join(appDir, f)),
  };
}

function main(): number {
  const appDir = fileURLToPath(new URL("..", import.meta.url));
  const base = process.argv[2] || "main";
  const files = changedFromBase(appDir, base);
  let plan: RelatedPlan;
  if (files === null) {
    console.log(`check-related: не удалось получить изменения против ${base} — все тесты`);
    plan = { reasons: [], steps: [{ cwd: ".", cmd: ["npm", "run", "typecheck"] }, { cwd: ".", cmd: ["npm", "test"] }] };
  } else {
    plan = planRelated(files, diskTree(appDir));
    console.log("check-related:");
    for (const r of plan.reasons) console.log(`  - ${r}`);
  }
  if (plan.steps.length) {
    const git = (args: string[]) => spawnSync("git", args, { cwd: appDir, encoding: "utf8" }).stdout?.trim() || undefined;
    const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const top = git(["rev-parse", "--show-toplevel"]);
    const source = common && top ? path.join(path.dirname(common), path.relative(top, appDir)) : null;
    try {
      ensureDependencies(appDir, source);
    } catch (error) {
      console.error(`check-related: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  for (const s of plan.steps) {
    console.log(showStep(s));
    const r = spawnSync(s.cmd[0]!, s.cmd.slice(1), { cwd: path.join(appDir, s.cwd), stdio: "inherit" });
    if (r.status !== 0) return r.status ?? 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
