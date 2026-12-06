// Команда sheberhana из пакета npm (`npx sheberhana`, `npm i -g sheberhana`). Пакет лежит под node_modules, а Node
// не исполняет TypeScript внутри node_modules. Поэтому команда копирует приложение пакета в папку данных —
// ~/.sheberhana/app/<версия>-<сборка>, один раз на сборку — и передаёт копии свои аргументы: там сервис и команда
// работают так же, как из репозитория. Без аргументов — install: `npx sheberhana` ставит службу одной командой.
// Файл — на JavaScript: он исполняется из node_modules. Пакет собирает app/scripts/pack.ts.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Отметка собранного пакета: JSON {version, build}. */
export const STAMP = "PACKAGED";

/** Замок зависимостей сервиса в пакете: npm не кладёт package-lock.json в пакет, в копии он получает своё имя. */
export const LOCK = "sheberhana-lock.json";

/** Папка лежит под node_modules (пакет npm), а не в репозитории или своей копии. */
export function underNodeModules(dir) {
  return path.resolve(dir).split(path.sep).includes("node_modules");
}

/** Отметка пакета в папке приложения; нет или испорчена — null. */
export function readStamp(appDir) {
  let v;
  try {
    v = JSON.parse(fs.readFileSync(path.join(appDir, STAMP), "utf8"));
  } catch {
    return null;
  }
  const ok = (s) => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(s);
  return v && ok(v.version) && ok(v.build) ? { version: v.version, build: v.build } : null;
}

/** Папка данных sheberhana: SHEBERHANA_HOME или ~/.sheberhana. */
export function dataHome(env, userHome) {
  return env.SHEBERHANA_HOME || path.join(userHome, ".sheberhana");
}

/** Папка копии приложения этой сборки. */
export function copyDir(home, stamp) {
  return path.join(home, "app", `${stamp.version}-${stamp.build}`);
}

/**
 * Скопировать приложение пакета в папку данных; копия этой сборки уже есть — ничего не делать. Копия собирается
 * рядом и переименовывается целиком: недоделанной (оборвали посреди) она не бывает. Вернуть папку копии.
 */
export function ensureCopy(from, home, stamp) {
  const target = copyDir(home, stamp);
  const have = readStamp(target);
  if (have && have.version === stamp.version && have.build === stamp.build) return target;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    fs.cpSync(from, tmp, { recursive: true, filter: (src) => path.basename(src) !== "node_modules" });
    if (fs.existsSync(path.join(tmp, LOCK))) fs.renameSync(path.join(tmp, LOCK), path.join(tmp, "package-lock.json"));
    // на месте копии — папка без отметки (оборванная вручную, чужая): заменяется
    if (fs.existsSync(target) && readStamp(target) === null) fs.rmSync(target, { recursive: true, force: true });
    try {
      fs.renameSync(tmp, target);
    } catch (err) {
      // соседний запуск успел скопировать ту же сборку — берём его копию
      if (readStamp(target)?.build !== stamp.build) throw err;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return target;
}

/**
 * Команда пакета: скопировать приложение и запустить его команду с теми же аргументами (без аргументов — install).
 * Вернуть код выхода.
 */
export function main(argv, o) {
  const env = o.env ?? process.env;
  const log = o.log ?? ((line) => console.error(line));
  const stamp = readStamp(o.appDir);
  if (!stamp) {
    log(`sheberhana: в пакете нет отметки ${STAMP} — он собран не scripts/pack.ts; переустановите пакет`);
    return 1;
  }
  const home = dataHome(env, o.userHome ?? os.homedir());
  let target;
  try {
    target = ensureCopy(o.appDir, home, stamp);
  } catch (err) {
    log(`sheberhana: не удалось скопировать приложение в ${path.join(home, "app")}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const args = argv.length === 0 ? ["install"] : argv;
  const run = o.spawnSync ?? spawnSync;
  const r = run(o.node ?? process.execPath, [path.join(target, "bin", "sheberhana"), ...args], { stdio: "inherit", env });
  if (r.error) {
    log(`sheberhana: не удалось запустить ${target}: ${r.error.message}`);
    return 1;
  }
  return r.status ?? 1;
}
