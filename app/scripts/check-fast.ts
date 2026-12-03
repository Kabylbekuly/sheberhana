// Быстрая проверка исполнителя: typecheck и тесты только затронутых пакетов.
// Запуск из app/: node scripts/check-fast.ts [основная-ветка]  (по умолчанию main).
// Список изменений — git diff --name-only <ветка>...HEAD (плюс незакоммиченное). Подбор:
//  - shared/, любой package.json или package-lock.json, прочие файлы app/ вне web/ и server/ — полный прогон;
//  - web/ — typecheck web и `vitest related` по изменённым файлам (не src/ или только удалённые — все тесты web);
//  - server/ — typecheck server и тесты: изменённые, с именем изменённого модуля (runner/check.ts → runner-check*.test.ts)
//    и прямо импортирующие изменённый модуль; не src/ и не test/ — все тесты server.
// Скрипт печатает команды и выполняет их по очереди; первая упавшая останавливает прогон с её кодом.
// Полную проверку всё равно делает слияние.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface Step {
  /** Каталог запуска относительно app/. */
  cwd: string;
  cmd: string[];
}

export interface Plan {
  /** Почему такой прогон — печатается первой строкой. */
  reason: string;
  steps: Step[];
}

export interface TestInfo {
  /** Путь теста относительно app/: server/test/x.test.ts. */
  file: string;
  /** Относительные импорты теста, разрешённые в пути относительно app/. */
  imports: string[];
}

export interface PlanContext {
  /** Тесты server с их импортами (scanTests). */
  serverTests: TestInfo[];
  /** Есть ли файл (путь относительно app/): удалённые файлы vitest не передаём. */
  exists: (file: string) => boolean;
}

export const FULL_STEPS: Step[] = [
  { cwd: ".", cmd: ["npm", "test"] },
  { cwd: ".", cmd: ["npm", "run", "typecheck"] },
];

const full = (reason: string): Plan => ({ reason: `полный прогон: ${reason}`, steps: FULL_STEPS.map((s) => ({ ...s, cmd: [...s.cmd] })) });

const isTs = (f: string): boolean => /\.(m|c)?tsx?$/.test(f);
const stripExt = (f: string): string => f.replace(/\.(m|c)?tsx?$/, "");

/** Подбор команд по списку изменённых файлов (пути относительно app/). */
export function planCheck(changed: string[], ctx: PlanContext): Plan {
  const files = [...new Set(changed.map((f) => f.trim()).filter((f) => f !== ""))];
  const web: string[] = [];
  const server: string[] = [];
  for (const f of files) {
    const base = path.posix.basename(f);
    if (base === "package.json" || base === "package-lock.json") return full(`изменён ${f}`);
    if (f.startsWith("shared/")) return full(`изменён shared (${f})`);
    if (f.startsWith("web/")) web.push(f);
    else if (f.startsWith("server/")) server.push(f);
    else if (!f.includes("/") && f.endsWith(".md")) continue; // README.md и т. п. в app/
    else return full(`изменён ${f} вне web/ и server/`);
  }
  const steps: Step[] = [];
  const parts: string[] = [];

  if (web.length > 0) {
    steps.push({ cwd: ".", cmd: ["npm", "run", "typecheck", "-w", "@sheberhana/web"] });
    const inSrc = web.every((f) => f.startsWith("web/src/"));
    const alive = web.filter((f) => ctx.exists(f)).map((f) => f.slice("web/".length));
    if (inSrc && alive.length > 0) {
      steps.push({ cwd: ".", cmd: ["npm", "exec", "-w", "@sheberhana/web", "--", "vitest", "related", "--run", "--passWithNoTests", ...alive] });
      parts.push(`web: тесты, связанные с ${alive.length} файл(ами)`);
    } else {
      steps.push({ cwd: ".", cmd: ["npm", "test", "-w", "@sheberhana/web"] });
      parts.push(inSrc ? "web: файлы удалены — все тесты web" : "web: изменены не только src/ — все тесты web");
    }
  }

  if (server.length > 0) {
    steps.push({ cwd: ".", cmd: ["npm", "run", "typecheck", "-w", "@sheberhana/server"] });
    if (!server.every((f) => f.startsWith("server/src/") || f.startsWith("server/test/"))) {
      steps.push({ cwd: ".", cmd: ["npm", "test", "-w", "@sheberhana/server"] });
      parts.push("server: изменены не только src/ и test/ — все тесты server");
    } else {
      const tests = serverTestsFor(server, ctx);
      if (tests.length > 0) {
        steps.push({ cwd: "server", cmd: ["node", "--test", ...tests.map((t) => t.slice("server/".length))] });
        parts.push(`server: ${tests.length} тест(ов)`);
      } else {
        parts.push("server: подходящих тестов нет — только typecheck");
      }
    }
  }

  if (steps.length === 0) return { reason: "быстрый прогон: изменений в пакетах нет", steps };
  return { reason: `быстрый прогон: ${parts.join("; ")}`, steps };
}

/** Тесты server: изменённые, по имени изменённого модуля и прямо его импортирующие. */
function serverTestsFor(changed: string[], ctx: PlanContext): string[] {
  const out = new Set<string>();
  const known = new Set(ctx.serverTests.map((t) => t.file));
  const modules = new Set<string>();
  const names: string[] = [];
  for (const f of changed) {
    if (f.endsWith(".test.ts")) {
      if (known.has(f) || ctx.exists(f)) out.add(f);
      continue;
    }
    if (!isTs(f)) continue;
    modules.add(stripExt(f));
    if (f.startsWith("server/src/")) {
      const rel = stripExt(f.slice("server/src/".length)).split("/");
      const name = rel.at(-1)!;
      const dir = rel.length > 1 ? rel.at(-2)! : "";
      names.push(name);
      if (dir) names.push(`${dir}-${name}`);
    }
  }
  for (const t of ctx.serverTests) {
    const base = path.posix.basename(t.file).replace(/\.test\.ts$/, "");
    if (names.some((n) => base === n || base.startsWith(`${n}-`))) out.add(t.file);
    else if (t.imports.some((i) => modules.has(stripExt(i)))) out.add(t.file);
  }
  return [...out].sort();
}

const IMPORT_RE = /(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g;

/** Относительные импорты из текста модуля, разрешённые относительно app/. */
export function importsOf(file: string, text: string): string[] {
  const dir = path.posix.dirname(file);
  const out: string[] = [];
  for (const m of text.matchAll(IMPORT_RE)) out.push(path.posix.normalize(path.posix.join(dir, m[1]!)));
  return out;
}

/** Все *.test.ts под server/test с импортами. */
export function scanTests(appDir: string, pkg = "server"): TestInfo[] {
  const root = path.join(appDir, pkg, "test");
  const out: TestInfo[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.name.endsWith(".test.ts")) {
        const file = path.relative(appDir, abs).split(path.sep).join("/");
        out.push({ file, imports: importsOf(file, fs.readFileSync(abs, "utf8")) });
      }
    }
  };
  walk(root);
  return out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

function git(appDir: string, args: string[]): string[] | null {
  const r = spawnSync("git", args, { cwd: appDir, encoding: "utf8" });
  if (r.status !== 0) return null;
  return r.stdout.split("\n").filter((l) => l.trim() !== "");
}

/** Изменённые файлы относительно app/: ветка задачи против основной плюс незакоммиченное. */
export function changedFiles(appDir: string, base: string): string[] | null {
  const branch = git(appDir, ["diff", "--name-only", "--relative", `${base}...HEAD`]);
  if (branch === null) return null;
  const local = git(appDir, ["diff", "--name-only", "--relative", "HEAD"]) ?? [];
  return [...new Set([...branch, ...local])];
}

export function showStep(s: Step): string {
  const cmd = s.cmd.map((a) => (/^[\w@./:=-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`)).join(" ");
  return s.cwd === "." ? `$ ${cmd}` : `$ (cd ${s.cwd} && ${cmd})`;
}

function main(): number {
  const appDir = fileURLToPath(new URL("..", import.meta.url));
  const base = process.argv[2] || "main";
  const files = changedFiles(appDir, base);
  const plan =
    files === null
      ? full(`не удалось получить список изменений против ${base}`)
      : planCheck(files, { serverTests: scanTests(appDir), exists: (f) => fs.existsSync(path.join(appDir, f)) });
  console.log(`check-fast: ${plan.reason}`);
  for (const s of plan.steps) {
    console.log(showStep(s));
    const r = spawnSync(s.cmd[0]!, s.cmd.slice(1), { cwd: path.join(appDir, s.cwd), stdio: "inherit" });
    if (r.status !== 0) return r.status ?? 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
