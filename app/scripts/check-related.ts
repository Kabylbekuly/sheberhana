// Проверка задачи: typecheck, правила (scripts/check-rules.ts) и только тесты рядом с её изменениями. Запуск из app/: npm run check:related [основная-ветка].
// Полный прогон идёт отдельно, частями (scripts/test-part.ts); здесь — быстрый фильтр, который ловит поломку до слияния.
// Подбор по изменённым файлам (git diff от merge-base с основной плюс незакоммиченное):
//  - app/server, app/shared, app/scripts — тесты, которые импортируют изменённый файл напрямую или через один файл,
//    тесты с тем же именем (merge-queue.ts → merge-queue*.test.ts), сам изменённый тест; при правке исходников
//    сервера — ещё тесты, читающие исходники файлами (длина файлов, потолки строк); плюс явные правила EXTRA_TEST_RULES
//    для сквозных тестов за пределами глубины импортов; MANDATORY_TEST_RULES — тесты, которые идут в план всегда,
//    вне бюджета и кэша (правка shared/src/index*.ts → shared/test/index-blocks.test.ts);
//  - app/web — тесты той же папки: pages/<экран>/, components/<часть>/, i18n/ и т. п. Граф импортов на сайте не
//    помогает: все страницы подключены в общие маршруты, и правка любой тянет все тесты. Файлы в корне src/ — тесты
//    корня src/; помощники тестов (src/test/) и настройки сайта (vite.config.ts, tsconfig) — все тесты сайта;
//  - package.json, package-lock.json, tsconfig в корне app/ — все тесты областей кандидатами под бюджетом
//    (без бюджета — прежний npm test).
// Бюджет времени: оценка отобранных тестов области (времена из node_modules/.cache/sheberhana/test-timings.json,
// нет записи — 3 с) выше бюджета — тесты берутся по приоритету: (1) изменённые тесты, (2) прямые импортёры и то же
// имя, (3) импорт через один файл, (4) EXTRA_TEST_RULES и сканеры; хотя бы один тест области остаётся всегда.
// Отложенные уходят в полный прогон / CI. Бюджет по умолчанию 60 с, задаёт CHECK_RELATED_BUDGET_S, 0 выключает.
// Кэш прошедших тестов (node-тесты shared/server/scripts; сайт и сканеры не кэшируются): ключ — sha256 содержимого
// теста и всех его транзитивных локальных импортов (@sheberhana/shared — все shared/src/**), плюс lock-хэш
// node_modules и версия node. Ключи успешных прогонов лежат в node_modules/.cache/sheberhana/test-pass.json;
// тест с тем же ключом пропускается. CHECK_RELATED_NO_CACHE=1 выключает кэш.
// Потоки: workersFor() — CHECK_WORKERS или max(2, ядра / 4). Первая упавшая команда останавливает прогон с её кодом;
// сбой записи времён или кэша проверку не валит.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { changedFromBase, ensureDependencies, showStep, type Step } from "./check-affected.ts";
import {
  DEFAULT_TEST_MS,
  estimateMs,
  mergeTimings,
  nodeReporterArgs,
  readNodeReport,
  readTimings,
  readVitestReport,
  vitestReporterArgs,
  workersFor,
  writeTimings,
  type TimingsStore,
} from "./test-timings.ts";

export const WORKERS = 2;
/** Бюджет времени тестов области по умолчанию, мс. */
export const RELATED_BUDGET_MS = 60_000;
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

/**
 * Обязательные правила: тесты входят в план всегда — не откладываются бюджетом и не пропускаются кэшем.
 * Нужны там, где тест читает файл по пути (не импортом), и подбор по импортам его не видит:
 * index-blocks.test.ts проверяет разметку shared/src/index.ts и index-a..d.ts.
 */
export const MANDATORY_TEST_RULES: readonly ExtraTestRule[] = [
  { when: "shared/src/index.ts", tests: "shared/test/index-blocks.test.ts" },
  { when: "shared/src/index-*.ts", tests: "shared/test/index-blocks.test.ts" },
];

/** Что видно из файлов app/: список файлов области и чтение текста (в тестах — подмена). */
export interface Tree {
  /** Все файлы под каталогом app/<dir>, пути от app/. */
  list(dir: string): string[];
  read(file: string): string;
  exists(file: string): boolean;
}

/** Бюджет и кэш подбора; без opts план прежний — без урезания и пропуска. */
export interface RelatedOpts {
  /** Времена тестов для оценки; нет записи — DEFAULT_TEST_MS. */
  timings?: TimingsStore;
  /** Бюджет времени области, мс; по умолчанию RELATED_BUDGET_MS, 0 выключает урезание. */
  budgetMs?: number;
  /** Тест с тем же ключом уже прошёл — пропустить (только node-тесты, не сканеры). */
  cached?: (test: string) => boolean;
  /** Внутри исполнителя без SHEBER_RUN_NESTED=1: тесты только из nestedTest пропускаются сами — не отбираем их. */
  skipNested?: boolean;
}

/** Тесты шага плана: что запускать с репортёром времён и что писать в кэш при успехе. */
export interface StepTests {
  /** Номер шага в RelatedPlan.steps. */
  step: number;
  kind: "node" | "vitest";
  /** Тесты шага, пути от app/. */
  tests: string[];
  /** Из них кэшируемые: node-тесты, не сканеры. */
  cacheable: string[];
}

export interface RelatedPlan {
  reasons: string[];
  steps: Step[];
  tests?: StepTests[];
}

/** Ключи успешных прогонов тестов, путь от app/. */
export const PASS_CACHE_FILE = "node_modules/.cache/sheberhana/test-pass.json";

export interface PassCache {
  version: 1;
  /** Путь теста от app/ → ключ содержимого (testCacheKey). */
  tests: Record<string, string>;
}

const IMPORT_RE = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["'`]([^"'`]+)["'`]/g;
const SCANNER_RE = /["'`]\.\.\/src(\/[^"'`]*)?["'`]|["'`]\.\.["'`]\s*,\s*["'`]src["'`]/;
/** Тест, где все случаи объявлены через nestedTest (ни одного обычного test(...)). */
export const onlyNested = (text: string): boolean => /\bnestedTest\(/.test(text) && !/^\s*test(?:\.\w+)?\(/m.test(text);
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

/**
 * Ключ теста для кэша: sha256 версии node, lock-хэша и содержимого теста со всеми транзитивными
 * локальными импортами; импорт @sheberhana/shared тянет все shared/src/**. Правка чужого файла ключ не меняет.
 */
export function testCacheKey(tree: Tree, test: string, lockHash: string): string {
  const closure = new Map<string, string | null>();
  const queue = [test];
  let shared = false;
  while (queue.length > 0) {
    const f = queue.pop()!;
    if (closure.has(f)) continue;
    if (!tree.exists(f)) {
      closure.set(f, null);
      continue;
    }
    const text = tree.read(f);
    closure.set(f, text);
    for (const m of text.matchAll(IMPORT_RE)) {
      const spec = m[1]!;
      if (spec === "@sheberhana/shared" || spec.startsWith("@sheberhana/shared/")) {
        if (!shared) {
          shared = true;
          queue.push(...tree.list("shared/src"));
        }
      } else if (spec.startsWith(".")) {
        queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(f), spec)));
      }
    }
  }
  const hash = createHash("sha256");
  hash.update(process.version);
  hash.update(lockHash);
  for (const f of [...closure.keys()].sort()) hash.update(JSON.stringify([f, closure.get(f)]));
  return hash.digest("hex");
}

/** Нет файла или он битый — пустой кэш. */
export function readPassCache(appDir: string): PassCache {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(appDir, PASS_CACHE_FILE), "utf8")) as Partial<PassCache> | null;
    if (!raw || raw.version !== 1 || typeof raw.tests !== "object" || raw.tests === null) return { version: 1, tests: {} };
    const tests: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.tests)) if (typeof v === "string") tests[k] = v;
    return { version: 1, tests };
  } catch {
    return { version: 1, tests: {} };
  }
}

/** Атомарная запись: временный файл и rename. */
export function writePassCache(appDir: string, cache: PassCache): void {
  const dest = path.join(appDir, PASS_CACHE_FILE);
  const tmp = `${dest}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(cache));
  fs.renameSync(tmp, dest);
}

/** Тесты области (node --test) рядом с изменёнными файлами: импорт на глубину 2, то же имя, сам тест. */
function nodeRelated(
  tree: Tree,
  area: string,
  testDir: string,
  changed: string[],
  scanners: boolean,
  hubCap = HUB_CAP,
): { tests: string[]; hubs: HubNote[]; prio: Map<string, number> } {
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
  const prio = new Map<string, number>();
  const add = (t: string, p: number) => {
    tests.add(t);
    if (p < (prio.get(t) ?? Infinity)) prio.set(t, p);
  };
  const testFiles = files.filter(inTests);
  for (const c of changed) {
    if (inTests(c) && tree.exists(c)) add(c, 1);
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
      for (const t of closest) add(t, 2);
    } else {
      for (const t of all) add(t, direct.has(t) || same.has(t) ? 2 : 3);
    }
  }
  if (scanners && changed.some((c) => c.startsWith(`${area}/src/`))) {
    for (const t of testFiles) if (isScanner(tree.read(t))) add(t, 4);
  }
  return { tests: [...tests].sort(), hubs, prio };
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

/** Отбор кандидатов по приоритету под бюджет; хотя бы один тест остаётся всегда. */
function budgetTake(
  cands: Map<string, number>,
  timings: TimingsStore,
  budgetMs: number,
  workers: number,
): { taken: string[]; deferred: string[] } {
  const sorted = [...cands.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  const all = sorted.map(([t]) => t);
  if (budgetMs <= 0 || estimateMs(all, timings, workers) <= budgetMs) return { taken: all.sort(), deferred: [] };
  const taken: string[] = [];
  const deferred: string[] = [];
  let sum = 0;
  for (const [t] of sorted) {
    const ms = (timings.files[t]?.ms ?? DEFAULT_TEST_MS) / Math.max(1, workers);
    if (taken.length === 0 || sum + ms <= budgetMs) {
      taken.push(t);
      sum += ms;
    } else {
      deferred.push(t);
    }
  }
  return { taken: taken.sort(), deferred };
}

/** Подбор команд по списку изменённых файлов от корня репозитория (git diff --name-only). */
export function planRelated(
  changed: string[],
  tree: Tree,
  workers = WORKERS,
  prefix = "app/",
  rules: readonly ExtraTestRule[] = EXTRA_TEST_RULES,
  opts?: RelatedOpts,
): RelatedPlan {
  const files = [...new Set(changed.map((f) => f.trim()).filter((f) => f.startsWith(prefix)))].map((f) => f.slice(prefix.length));
  if (files.length === 0) return { reasons: ["изменений в app/ нет — проверять нечего"], steps: [], tests: [] };
  const budgetMs = opts ? (opts.budgetMs ?? RELATED_BUDGET_MS) : 0;
  const timings: TimingsStore = opts?.timings ?? { version: 1, files: {} };
  const reasons: string[] = [];
  const steps: Step[] = [{ cwd: ".", cmd: ["npm", "run", "typecheck"] }];
  const stepTests: StepTests[] = [];
  const root = files.filter((f) => !f.includes("/") && (f === "package.json" || f === "package-lock.json" || f.startsWith("tsconfig")));
  if (root.length > 0 && budgetMs <= 0) {
    reasons.push(`${root.join(", ")} — зависимости или настройки всех областей: все тесты`);
    steps.push({ cwd: ".", cmd: ["npm", "test"] });
    return { reasons: ["typecheck всех областей", ...reasons], steps, tests: [] };
  }
  steps.push({ cwd: ".", cmd: ["node", "scripts/check-rules.ts"] });
  if (root.length > 0) reasons.push(`${root.join(", ")} — зависимости или настройки всех областей: все тесты кандидатами, остальное — CI`);
  const extra = matchedExtraTests(files, tree, rules);
  const mandatory = new Set(matchedExtraTests(files, tree, rules === EXTRA_TEST_RULES ? MANDATORY_TEST_RULES : []));
  let cachedCount = 0;
  let deferredCount = 0;
  let deferredMs = 0;
  // область, каталог её тестов, откуда запускать, искать ли тесты, читающие исходники
  const areas: [string, string, string, boolean][] = [
    ["shared", "shared/test/", "shared", false],
    ["server", "server/test/", "server", true],
    ["scripts", "scripts/", ".", false],
  ];
  for (const [area, testDir, cwd, scanners] of areas) {
    const mine = files.filter((f) => f.startsWith(`${area}/`));
    const areaMandatory = [...mandatory].filter((t) => t.startsWith(testDir));
    const areaExtra = [...new Set([...extra, ...areaMandatory])].filter((t) => t.startsWith(testDir));
    const rootAll = root.length > 0 ? tree.list(area).filter((f) => f.startsWith(testDir) && isTest(f) && tree.exists(f)) : [];
    if (mine.length === 0 && areaExtra.length === 0 && rootAll.length === 0) continue;
    const related = mine.length > 0 ? nodeRelated(tree, area, testDir, mine, scanners) : { tests: [], hubs: [], prio: new Map<string, number>() };
    const cands = new Map<string, number>(related.prio);
    for (const t of areaExtra) if (!cands.has(t)) cands.set(t, 4);
    for (const t of areaMandatory) cands.set(t, 0);
    for (const t of rootAll) if (!cands.has(t)) cands.set(t, 4);
    if (opts?.skipNested) for (const t of [...cands.keys()]) if (onlyNested(tree.read(t))) cands.delete(t);
    const cacheable = new Set([...cands.keys()].filter((t) => !isScanner(tree.read(t)) && !mandatory.has(t)));
    if (opts?.cached) {
      for (const t of [...cands.keys()]) {
        if (cacheable.has(t) && !mandatory.has(t) && opts.cached(t)) {
          cands.delete(t);
          cacheable.delete(t);
          cachedCount++;
        }
      }
    }
    const bt = budgetTake(cands, timings, budgetMs, workers);
    const taken = [...new Set([...bt.taken, ...areaMandatory])].sort();
    const deferred = bt.deferred.filter((t) => !mandatory.has(t));
    deferredCount += deferred.length;
    deferredMs += estimateMs(deferred, timings, workers);
    reasons.push(
      mine.length > 0
        ? `app/${area} (${mine.length} файл.) — тестов рядом: ${taken.length}`
        : rootAll.length > 0
          ? `app/${area} — все тесты кандидатами: ${taken.length}`
          : `app/${area} — по правилам: ${taken.length}`,
    );
    for (const h of related.hubs) {
      const takenHub = new Set([...h.near, ...areaExtra]).size;
      reasons.push(`узел ${prefix}${h.file}: взято ${takenHub} из ${h.total} тестов, остальное — полный прогон / CI`);
    }
    if (taken.length > 0) {
      steps.push(nodeStep(cwd, taken, workers));
      stepTests.push({ step: steps.length - 1, kind: "node", tests: taken, cacheable: taken.filter((t) => cacheable.has(t)) });
    }
  }
  const web = files.filter((f) => f.startsWith("web/"));
  const webExtra = extra.filter((t) => t.startsWith("web/src/"));
  const webAll = root.length > 0 ? tree.list("web/src").filter(isTest) : [];
  if (web.length > 0 || webExtra.length > 0 || webAll.length > 0) {
    const r = web.length > 0 ? webRelated(tree, web) : { all: false, tests: [] };
    if (r.all && budgetMs <= 0) {
      reasons.push("помощники тестов или настройки сайта — все тесты сайта");
      steps.push({ cwd: "web", cmd: ["npx", "vitest", "run", `--maxWorkers=${workers}`] });
      stepTests.push({ step: steps.length - 1, kind: "vitest", tests: r.tests, cacheable: [] });
    } else {
      const cands = new Map<string, number>();
      if (r.all) for (const t of r.tests) cands.set(t, 4);
      else for (const t of r.tests) cands.set(t, web.includes(t) ? 1 : 2);
      for (const t of webExtra) if (!cands.has(t)) cands.set(t, 4);
      for (const t of webAll) if (!cands.has(t)) cands.set(t, 4);
      const { taken, deferred } = budgetTake(cands, timings, budgetMs, workers);
      deferredCount += deferred.length;
      deferredMs += estimateMs(deferred, timings, workers);
      reasons.push(
        r.all
          ? `помощники тестов или настройки сайта — все тесты сайта кандидатами: ${taken.length}`
          : web.length > 0
            ? `app/web (${web.length} файл.) — тестов в тех же папках: ${taken.length}`
            : `app/web — все тесты кандидатами: ${taken.length}`,
      );
      if (taken.length > 0) {
        steps.push({ cwd: "web", cmd: ["npx", "vitest", "run", `--maxWorkers=${workers}`, ...taken.map((t) => t.slice("web/".length))] });
        stepTests.push({ step: steps.length - 1, kind: "vitest", tests: taken, cacheable: [] });
      }
    }
  }
  if (cachedCount > 0) reasons.push(`из кэша: ${cachedCount} тестов`);
  if (deferredCount > 0) reasons.push(`отложено бюджетом: ${deferredCount} тестов (~${Math.round(deferredMs / 1000)} с) — полный прогон / CI`);
  return { reasons: ["typecheck всех областей и check-rules — есть изменения в app/", ...reasons], steps, tests: stepTests };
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

function main(): number {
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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
