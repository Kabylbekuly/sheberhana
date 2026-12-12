// Кэш прошедших тестов для check:related (вынесен из check-related.ts): ключ теста и чтение/запись node_modules/.cache/sheberhana/test-pass.json.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Tree } from "./check-related.ts";


/** Ключи успешных прогонов тестов, путь от app/. */
export const PASS_CACHE_FILE = "node_modules/.cache/sheberhana/test-pass.json";

export interface PassCache {
  version: 1;
  /** Путь теста от app/ → ключ содержимого (testCacheKey). */
  tests: Record<string, string>;
}

export const IMPORT_RE = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["'`]([^"'`]+)["'`]/g;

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
