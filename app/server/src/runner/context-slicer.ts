import fs from "node:fs";
import path from "node:path";

// Context Slicer: до старта исполнителя, без модели и быстро (бюджет ~100 мс), собирает «Карту scope» —
// экспорты файлов из scope и связанные с ними тесты. Экономит агенту первые разведочные ходы.

/** Сводка одного пути scope. */
export interface ScopeSlice {
  path: string;
  /** Файла пока нет — агент его создаст. */
  missing: boolean;
  /** Путь — тестовый файл. */
  isTest: boolean;
  /** Имена экспортов: `function foo`, `type Bar` … */
  exports: string[];
  /** Тесты, связанные с файлом (по имени или импорту), относительно корня рабочей копии. */
  tests: string[];
}

export interface SliceOptions {
  /** Бюджет времени, мс; по исчерпании оставшиеся файлы не разбираются. */
  budgetMs?: number;
  /** Часы для тестов. */
  now?: () => number;
}

const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST = /\.test\.(ts|tsx)$/;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", ".turbo"]);
/** Больше не читаем: огромные файлы не разбираем, в сводке это шум. */
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TEST_FILES = 2000;
const MAX_EXPORTS = 40;
const MAX_TESTS = 8;
/** Файлов из каталога scope, не больше. */
const MAX_DIR_FILES = 30;

const EXPORT_RE =
  /^export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(function\*?|const|let|var|class|abstract\s+class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm;
const EXPORT_LIST_RE = /^export\s+(type\s+)?\{([^}]*)\}/gm;

/** Экспорты исходника: `function foo`, `const BAR`, `type Baz`, `{ a, b }` — без повторов, по порядку. */
export function parseExports(src: string): string[] {
  const out: string[] = [];
  const add = (s: string) => {
    if (!out.includes(s)) out.push(s);
  };
  const found: Array<{ at: number; text: string }> = [];
  for (const m of src.matchAll(EXPORT_RE)) {
    const kind = m[1]!.replace(/\s+/g, " ").replace("abstract class", "class").replace("function*", "function");
    found.push({ at: m.index, text: `${kind} ${m[2]}` });
  }
  for (const m of src.matchAll(EXPORT_LIST_RE)) {
    const names = m[2]!
      .split(",")
      .map((s) => s.trim().split(/\s+as\s+/).pop()!.replace(/^type\s+/, "").trim())
      .filter((s) => /^[A-Za-z_$][\w$]*$/.test(s));
    for (const n of names) found.push({ at: m.index, text: m[1] ? `type ${n}` : n });
  }
  if (/^export\s+default\s+(?!(?:async\s+)?(?:function|class)\s+[A-Za-z_$])/m.test(src)) {
    found.push({ at: src.search(/^export\s+default\s/m), text: "default" });
  }
  found.sort((a, b) => a.at - b.at);
  for (const f of found) add(f.text);
  return out;
}

/** Ближайший вверх каталог с package.json (не выше root); нет — root. */
function packageRoot(root: string, dir: string): string {
  let d = dir;
  while (d.startsWith(root) && d.length >= root.length) {
    if (fs.existsSync(path.join(d, "package.json"))) return d;
    if (d === root) break;
    d = path.dirname(d);
  }
  return root;
}

function listFiles(dir: string, match: RegExp, limit: number, deadline: () => boolean): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    if (out.length >= limit || deadline()) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= limit) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(p);
      } else if (e.isFile() && match.test(e.name)) out.push(p);
    }
  };
  walk(dir);
  return out;
}

function readSmall(file: string): string | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Начало файла: импорты теста — в шапке, весь файл не читаем. */
function readHead(file: string, bytes = 8 * 1024): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Имя модуля без расширения: `stuck-detector.ts` → `stuck-detector`, `index.tsx` у папки — имя папки. */
function moduleName(file: string): string {
  const base = path.basename(file).replace(SOURCE, "");
  return base === "index" ? path.basename(path.dirname(file)) : base;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Сводка scope: для каждого пути — экспорты и связанные тесты. Тест связан с файлом, если импортирует его
 * (`…/name.ts"` или `…/name"`) или в имени теста есть имя модуля. Каталог в scope раскрывается в его исходники.
 */
export function sliceScope(root: string, scope: string[], opts: SliceOptions = {}): ScopeSlice[] {
  const now = opts.now ?? Date.now;
  const t0 = now();
  const budget = opts.budgetMs ?? 100;
  const deadline = () => now() - t0 > budget;
  const rel = (p: string) => path.relative(root, p).split(path.sep).join("/");

  // пути scope → файлы
  const files: string[] = [];
  for (const raw of scope) {
    const clean = raw.trim().replace(/^\.\//, "").replace(/\/+$/, "");
    if (!clean || clean.includes("*")) continue;
    const abs = path.resolve(root, clean);
    if (!abs.startsWith(root)) continue;
    let isDir = false;
    try {
      isDir = fs.statSync(abs).isDirectory();
    } catch {
      /* нет файла */
    }
    if (isDir) files.push(...listFiles(abs, SOURCE, MAX_DIR_FILES, deadline));
    else files.push(abs);
  }
  const unique = [...new Set(files)];

  // тестовые файлы пакетов, к которым относятся пути scope; читаем каждый не больше раза
  const testCache = new Map<string, string[]>();
  const testText = new Map<string, string | null>();
  const testsOf = (pkg: string) => {
    let list = testCache.get(pkg);
    if (!list) {
      list = deadline() ? [] : listFiles(pkg, TEST, MAX_TEST_FILES, deadline);
      testCache.set(pkg, list);
    }
    return list;
  };

  // сперва экспорты всех файлов (дёшево), потом поиск тестов — его первым режет бюджет
  const out: ScopeSlice[] = [];
  for (const abs of unique) {
    const isTest = TEST.test(abs);
    const src = deadline() ? null : readSmall(abs);
    const slice: ScopeSlice = { path: rel(abs), missing: !fs.existsSync(abs), isTest, exports: [], tests: [] };
    out.push(slice);
    if (src !== null && !isTest && SOURCE.test(abs)) slice.exports = parseExports(src).slice(0, MAX_EXPORTS);
  }
  for (const [i, abs] of unique.entries()) {
    const slice = out[i]!;
    if (deadline()) break;
    if (slice.isTest || !SOURCE.test(abs)) continue;
    const name = moduleName(abs);
    const importRe = new RegExp(
      `(?:from|import|import\\(|require\\()\\s*["'][^"'\\n]*/${escapeRe(path.basename(abs).replace(SOURCE, ""))}(?:\\.[cm]?[jt]sx?)?["']`,
    );
    for (const t of testsOf(packageRoot(root, path.dirname(abs)))) {
      if (slice.tests.length >= MAX_TESTS || deadline()) break;
      let hit = path.basename(t).includes(name);
      if (!hit) {
        if (!testText.has(t)) testText.set(t, readHead(t));
        hit = importRe.test(testText.get(t) ?? "");
      }
      if (hit) slice.tests.push(rel(t));
    }
  }
  return out;
}

/** Блок задания «Карта scope»; пустой scope — пустая строка. */
export function scopeMapBlock(slices: ScopeSlice[]): string {
  if (slices.length === 0) return "";
  const lines = ["Карта scope (собрана до старта, без чтения файлов заново — сверься по месту):"];
  for (const s of slices) {
    if (s.missing) {
      lines.push(`- ${s.path} — файла нет, создать`);
      continue;
    }
    if (s.isTest) {
      lines.push(`- ${s.path} — тест`);
      continue;
    }
    const exp = s.exports.length > 0 ? `экспорты: ${s.exports.join(", ")}` : "экспортов нет";
    const tests = s.tests.length > 0 ? `; тесты: ${s.tests.join(", ")}` : "; тестов не найдено";
    lines.push(`- ${s.path} — ${exp}${tests}`);
  }
  return lines.join("\n");
}

/** Карта scope для задания; сбой чтения — пустая строка, запуск не роняем. */
export function scopeMap(root: string, scope: string[], opts: SliceOptions = {}): string {
  try {
    return scopeMapBlock(sliceScope(path.resolve(root), scope, opts));
  } catch {
    return "";
  }
}
