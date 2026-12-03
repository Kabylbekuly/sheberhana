import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export interface LoadedModule<T> {
  /** Имя файла без `.ts`. */
  name: string;
  mod: T;
}

/**
 * Модули папки: файлы `*.ts` (кроме `*.test.ts` и `*.d.ts`) по алфавиту имени,
 * у которых есть экспорт `key`; остальные файлы — вспомогательные, пропускаются.
 * Читает синхронно (`require` модулей ES, как db/migration-files.ts), чтобы `buildApp` и
 * список инструментов MCP оставались синхронными. Нет папки — пустой список.
 */
export function loadDir<T>(dir: string, key: string): LoadedModule<T>[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: LoadedModule<T>[] = [];
  // по имени без `.ts`: иначе «rooms-telegram.ts» встаёт раньше «rooms.ts» («-» < «.»)
  const byName = (f: string) => f.replace(/\.ts$/, "");
  for (const file of names.sort((a, b) => (byName(a) < byName(b) ? -1 : byName(a) > byName(b) ? 1 : 0))) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file.endsWith(".d.ts")) continue;
    const mod = require(path.join(dir, file)) as Record<string, unknown>;
    if (mod[key] === undefined) continue;
    out.push({ name: file.slice(0, -3), mod: mod as T });
  }
  return out;
}
