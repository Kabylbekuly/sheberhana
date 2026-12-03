import type { DatabaseSync } from "node:sqlite";
import { failTail } from "../core/board.ts";
import { getSetting, setSetting } from "../db/settings.ts";
import { git } from "../git/exec.ts";

// Память проверенных деревьев, состояние полного прогона и тексты заметок очереди слияния.
// Вынесено из merge-queue.ts; публичное реэкспортируется оттуда.

export function folderNote(folderBranch: string, mainBranch: string): string {
  const where = folderBranch === "HEAD" ? "на отсоединённом HEAD" : `на ветке ${folderBranch}`;
  return `папка проекта ${where}, влито в ${mainBranch}; рабочая копия не тронута`;
}

/**
 * Заметка в журнал задачи о проверке, упавшей при слиянии: упавшие тесты и конец вывода. Пусто — нечего писать.
 * mergeCheck — упала команда merge_check проекта (дважды, с повтором): заметка пишется всегда и говорит, что
 * упало на слитом дереве, а не при закрытии задачи.
 */
export function mergeCheckNote(output: string, failed: string[] = [], mergeCheck = false): string {
  const parts: string[] = [];
  if (failed.length) parts.push(`упали: ${failed.join("; ")}`);
  const tail = failTail(output);
  if (tail) parts.push(`конец вывода проверки:\n${tail}`);
  if (mergeCheck) {
    const head = "тесты при слиянии (merge_check проекта на слитом с основной веткой дереве, не при закрытии) не прошли и при повторе";
    return parts.length ? `${head} — ${parts.join("\n")}` : head;
  }
  return parts.length ? `проверка при слиянии не прошла — ${parts.join("\n")}` : "";
}

/** Заметка о влитой задаче, чей merge_check упал и прошёл со второго раза. */
export function flakyNote(failed: string[] = []): string {
  return `нестабильные тесты: ${failed.length ? failed.join("; ") : "имена тестов не выделены"} — merge_check упал при слиянии и прошёл при повторе`;
}

// Полная проверка — не после каждой задачи, а раз в N слитых (настройка full_check_every, по умолчанию 20):
// задача проверяет своё (npm run check:affected), слияние того же дерева не гоняет ничего, а полный прогон идёт
// в фоне на основной ветке. Упал — заводится задача на починку (один сбой с тем же списком тестов — одна задача).

export const DEFAULT_FULL_CHECK_EVERY = 20;
export const FULL_CHECK_COMMAND =
  "test ! -f app/package.json || (cd app && { [ node_modules/.package-lock.json -nt package-lock.json ] || npm ci --silent; } && npm test && npm run typecheck)";
const TREES_KEEP = 50;
export const SINCE_KEEP = 200;

/** Раз в сколько слияний идёт полный прогон: full_check_every, целое от 1. */
export function getFullCheckEvery(db: DatabaseSync): number {
  const raw = getSetting(db, "full_check_every");
  const n = Number(raw);
  return raw !== undefined && Number.isInteger(n) && n >= 1 ? n : DEFAULT_FULL_CHECK_EVERY;
}

/** Хэш дерева коммита HEAD в каталоге; нет git или коммита — пустая строка. */
export async function treeOf(dir: string): Promise<string> {
  const r = await git(dir, ["rev-parse", "--verify", "-q", "HEAD^{tree}"]);
  return r.code === 0 ? r.stdout.trim() : "";
}

export function readJson<T>(db: DatabaseSync, key: string, fallback: T): T {
  const raw = getSetting(db, key);
  if (raw === undefined) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

// Запись в checked_trees: дерево без команды — проверено при закрытии или слиянием без merge_check (как раньше);
// «дерево<TAB>команда» — проверено этой командой при слиянии (merge_check проекта).
function treeEntry(tree: string, command?: string): string {
  return command ? `${tree}\t${command}` : tree;
}

/**
 * Запомнить дерево, на котором проверка прошла (при done и при слиянии): такое же дерево повторно не проверяется.
 * command — проверено этой командой (merge_check): такую запись засчитывает только та же команда.
 */
export function rememberCheckedTree(db: DatabaseSync, projectId: number, tree: string, command?: string): void {
  if (tree === "") return;
  const key = `checked_trees:${projectId}`;
  const entry = treeEntry(tree, command);
  const list = readJson<string[]>(db, key, []).filter((t) => t !== entry);
  list.push(entry);
  setSetting(db, key, JSON.stringify(list.slice(-TREES_KEEP)));
}

/** Дерево уже проверено: без command — любой проверкой закрытия или слияния без merge_check; с command — только ею. */
export function isTreeChecked(db: DatabaseSync, projectId: number, tree: string, command?: string): boolean {
  return tree !== "" && readJson<string[]>(db, `checked_trees:${projectId}`, []).includes(treeEntry(tree, command));
}

export interface FullCheckState {
  /** Слияний проекта всего. */
  count: number;
  /** Влитые задачи с прошлого зелёного полного прогона. */
  since: string[];
  /** Последний сбой: подпись списка упавших тестов и задача на починку. */
  failure?: { sig: string; task: string };
}

/** Подпись сбоя: упавшие тесты по алфавиту; имён нет — последние строки вывода. */
export function failureSignature(failed: string[] | undefined, output: string): string {
  if (failed && failed.length > 0) return [...failed].sort().join("\n");
  return `вывод: ${output.split("\n").filter((l) => l.trim() !== "").slice(-3).join(" | ")}`.slice(0, 500);
}

export function fixTaskBody(failed: string[], output: string, since: string[]): string {
  const list = failed.length > 0 ? failed.map((f) => `- ${f}`).join("\n") : "- имена упавших тестов не выделены, см. вывод ниже";
  return [
    "## Цель",
    "Полный прогон `npm test && npm run typecheck` на основной ветке упал. Найти причину и починить; если сбой случайный (таймаут, нагрузка) — стабилизировать тест.",
    "",
    "Упавшие тесты:",
    list,
    "",
    "Влито с прошлого зелёного полного прогона:",
    since.length > 0 ? since.map((s) => `- ${s}`).join("\n") : "- (список пуст)",
    "",
    "Конец вывода:",
    "```",
    output,
    "```",
    "",
    "## Критерии готовности",
    "- [ ] Упавшие тесты проходят, полный прогон зелёный",
    "",
    "## Итог",
    "",
  ].join("\n");
}
