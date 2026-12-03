// Проверка задачи: только то, что она затронула. Запуск из app/: npm run check:affected [основная-ветка].
// Список изменений — git diff --name-only <merge-base основной>...HEAD (плюс незакоммиченное). Подбор:
//  - app/server/**  → тесты сервера;
//  - app/web/**     → тесты сайта;
//  - app/shared/**  → тесты shared и сервера (сайт — только typecheck, без vitest);
//  - app/scripts/** → тесты scripts;
//  - typecheck всех рабочих областей — всегда, если есть изменения в app/;
//  - только вне app/ (docs/** и т. п.) — ничего.
// Корневой package.json / package-lock.json / tsconfig — зависимости всех областей: все тесты.
// Печатает, что выбрано и почему; первая упавшая команда останавливает прогон с её кодом.
// Полный прогон (npm test && npm run typecheck) делает сервис раз в N слитых задач.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface Step {
  /** Каталог запуска относительно app/. */
  cwd: string;
  cmd: string[];
}

export interface AffectedPlan {
  /** Что выбрано и почему — печатается до запуска. */
  reasons: string[];
  steps: Step[];
}

const step = (...cmd: string[]): Step => ({ cwd: ".", cmd });

/**
 * Подбор команд по списку изменённых файлов от корня репозитория (git diff --name-only).
 * Файлы вне app/ тестов не требуют.
 */
export function planAffected(changed: string[], prefix = "app/"): AffectedPlan {
  const files = [...new Set(changed.map((f) => f.trim()).filter((f) => f.startsWith(prefix)))].map((f) => f.slice(prefix.length));
  if (files.length === 0) return { reasons: ["изменений в app/ нет — проверять нечего"], steps: [] };

  const area = (name: string) => files.filter((f) => f.startsWith(`${name}/`));
  const server = area("server");
  const web = area("web");
  const shared = area("shared");
  const scripts = area("scripts");
  const root = files.filter((f) => !f.includes("/") && (f === "package.json" || f === "package-lock.json" || f.startsWith("tsconfig")));

  const reasons: string[] = [];
  const steps: Step[] = [];
  const add = (reason: string, s: Step) => {
    reasons.push(reason);
    steps.push(s);
  };

  if (root.length > 0) {
    add(`${root.join(", ")} — зависимости или настройки всех областей: все тесты`, step("npm", "test"));
  } else {
    if (shared.length > 0) add(`app/shared (${shared.length} файл.) — тесты shared; сайт — только typecheck`, step("npm", "test", "-w", "@sheberhana/shared"));
    if (server.length > 0 || shared.length > 0) {
      add(
        server.length > 0 ? `app/server (${server.length} файл.) — тесты сервера` : "app/shared затрагивает сервер — тесты сервера",
        step("npm", "test", "-w", "@sheberhana/server"),
      );
    }
    if (web.length > 0) add(`app/web (${web.length} файл.) — тесты сайта`, step("npm", "test", "-w", "@sheberhana/web"));
    if (scripts.length > 0) add(`app/scripts (${scripts.length} файл.) — тесты scripts`, step("node", "--test", "scripts/*.test.ts"));
  }
  add("typecheck всех областей — есть изменения в app/", step("npm", "run", "typecheck"));
  return { reasons, steps };
}

function git(cwd: string, args: string[]): string[] | null {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) return null;
  return r.stdout.split("\n").filter((l) => l.trim() !== "");
}

/** Изменённые файлы от корня репозитория: ветка против merge-base основной плюс незакоммиченное. */
export function changedFromBase(cwd: string, base: string): string[] | null {
  const mb = git(cwd, ["merge-base", base, "HEAD"])?.[0];
  if (!mb) return null;
  const branch = git(cwd, ["diff", "--name-only", "--no-renames", `${mb}...HEAD`]);
  if (branch === null) return null;
  const local = git(cwd, ["diff", "--name-only", "--no-renames", "HEAD"]) ?? [];
  // git diff печатает пути от корня репозитория, ls-files — от cwd: приводим к корню
  const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard"]) ?? [];
  const top = git(cwd, ["rev-parse", "--show-toplevel"])?.[0] ?? cwd;
  const rel = path.relative(top, cwd).split(path.sep).join("/");
  const fromCwd = untracked.map((f) => (rel ? `${rel}/${f}` : f));
  return [...new Set([...branch, ...local, ...fromCwd])];
}

export function showStep(s: Step): string {
  const cmd = s.cmd.map((a) => (/^[\w@./:=*-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`)).join(" ");
  return s.cwd === "." ? `$ ${cmd}` : `$ (cd ${s.cwd} && ${cmd})`;
}

function main(): number {
  const appDir = fileURLToPath(new URL("..", import.meta.url));
  const base = process.argv[2] || "main";
  const files = changedFromBase(appDir, base);
  let plan: AffectedPlan;
  if (files === null) {
    console.log(`check-affected: не удалось получить изменения против ${base} — полный прогон`);
    plan = { reasons: [], steps: [step("npm", "test"), step("npm", "run", "typecheck")] };
  } else {
    plan = planAffected(files);
    console.log("check-affected:");
    for (const r of plan.reasons) console.log(`  - ${r}`);
  }
  if (plan.steps.length) {
    const common = git(appDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])?.[0];
    const top = git(appDir, ["rev-parse", "--show-toplevel"])?.[0];
    const source = common && top ? path.join(path.dirname(common), path.relative(top, appDir)) : null;
    try {
      ensureDependencies(appDir, source);
    } catch (error) {
      console.error(`check-affected: ${error instanceof Error ? error.message : String(error)}`);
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

/** Сравниваем содержимое lock, а не время checkout. Существующая устаревшая метка требует установки. */
export function ensureDependencies(
  app: string,
  source: string | null,
  run: (cmd: string[]) => number = (cmd) => spawnSync(cmd[0]!, cmd.slice(1), { cwd: app, stdio: "inherit" }).status ?? 1,
  log: (message: string) => void = console.log,
): void {
  const lock = fs.readFileSync(path.join(app, "package-lock.json"));
  const hash = createHash("sha256").update(lock).digest("hex");
  const modules = path.join(app, "node_modules");
  const marker = path.join(modules, ".sheberhana-lock-hash");
  const isDir = (p: string) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
  const sourceMatches = () => source !== null && path.resolve(source) !== path.resolve(app) &&
    isDir(path.join(source, "node_modules")) && fs.existsSync(path.join(source, "package-lock.json")) &&
    lock.equals(fs.readFileSync(path.join(source, "package-lock.json"))) &&
    (!fs.existsSync(path.join(source, "node_modules/.sheberhana-lock-hash")) ||
      fs.readFileSync(path.join(source, "node_modules/.sheberhana-lock-hash"), "utf8").trim() === hash);
  if (isDir(modules) && (fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim() === hash : sourceMatches())) {
    fs.writeFileSync(marker, hash);
    log("зависимости: lock совпадает — npm ci пропущен");
    return;
  }
  log("зависимости: npm ci --prefer-offline");
  if (run(["npm", "ci", "--prefer-offline"]) !== 0) {
    if (!sourceMatches()) throw new Error("не удалось установить зависимости: npm ci завершился ошибкой, в основной копии нет node_modules с тем же lock-файлом");
    log("npm ci завершился ошибкой — восстанавливаем зависимости из основной копии (cp -cR)");
    // npm ci мог оставить неполную папку; cp не должен вложить в неё ещё один node_modules.
    for (const relative of ["node_modules", "web/node_modules"]) {
      const dest = path.join(app, relative);
      fs.rmSync(dest, { recursive: true, force: true });
      const src = path.join(source!, relative);
      if (!isDir(src)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (run(["cp", "-cR", src, dest]) !== 0) {
        fs.rmSync(modules, { recursive: true, force: true });
        throw new Error(`не удалось восстановить зависимости: cp -cR ${relative}`);
      }
    }
  }
  fs.writeFileSync(marker, hash);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
