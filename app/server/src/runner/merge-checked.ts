import type { DatabaseSync } from "node:sqlite";
import { failTail } from "../core/board.ts";
import { compileZoneMatcher } from "../core/tree.ts";
import { getSetting, setSetting } from "../db/settings.ts";
import { git } from "../git/exec.ts";
import type { CheckResult } from "./check.ts";

// Память проверенных деревьев, состояние полного прогона и тексты заметок очереди слияния.
// Вынесено из merge-queue.ts; публичное реэкспортируется оттуда.

export function folderNote(folderBranch: string, mainBranch: string): string {
  const where = folderBranch === "HEAD" ? "на отсоединённом HEAD" : `на ветке ${folderBranch}`;
  return `папка проекта ${where}, влито в ${mainBranch}; рабочая копия не тронута`;
}

/**
 * Заметка в журнал задачи о проверке, упавшей при слиянии: упавшие тесты и конец вывода. Пусто — нечего писать.
 * mergeCheck — упала команда merge_check проекта: заметка пишется всегда и говорит, что упало на слитом дереве,
 * а не при закрытии задачи. Был ли повтор, решает runCheck (отдельный повтор упавших файлов) — об этом его вывод.
 */
export function mergeCheckNote(output: string, failed: string[] = [], mergeCheck = false): string {
  const parts: string[] = [];
  if (failed.length) parts.push(`упали: ${failed.join("; ")}`);
  const tail = failTail(output);
  if (tail) parts.push(`конец вывода проверки:\n${tail}`);
  if (mergeCheck) {
    const head = "тесты при слиянии (merge_check проекта на слитом с основной веткой дереве, не при закрытии) не прошли";
    return parts.length ? `${head} — ${parts.join("\n")}` : head;
  }
  return parts.length ? `проверка при слиянии не прошла — ${parts.join("\n")}` : "";
}

/** Заметка о влитой задаче, чья проверка при слиянии упала и прошла после отдельного повтора файлов (CheckResult.flaky). */
export function flakyNote(files: string[] = []): string {
  return `нестабильные тесты: ${files.length ? files.join("; ") : "имена тестов не выделены"} — проверка при слиянии упала, файлы прошли при отдельном повторе, повтор всей проверки прошёл`;
}

// Полная проверка — не после каждой задачи, а раз в N слитых (настройка full_check_every, по умолчанию 20, 0 — выкл):
// задача проверяет своё (npm run check:affected), слияние того же дерева не гоняет ничего, а полный прогон идёт
// в фоне на основной ветке. Упал — заводится задача на починку (один сбой с тем же списком тестов — одна задача).

export const DEFAULT_FULL_CHECK_EVERY = 20;
export const FULL_CHECK_COMMAND =
  "test ! -f app/package.json || (cd app && { [ node_modules/.package-lock.json -nt package-lock.json ] || npm ci --silent; } && npm test && npm run typecheck)";
const TREES_KEEP = 50;
export const SINCE_KEEP = 200;

// Полный прогон по частям: все тесты разом рядом с агентами съедают память машины (05.12.2026 ночью упал без
// памяти). Поэтому N частей (full_check_parts, по умолчанию 10) идут по одной, с паузой full_check_pause_min
// (по умолчанию 10 мин) между ними; часть — `npm run test:part -- k/N` (app/scripts/test-part.ts): своя доля
// тестов в 2 потока. Прогон растягивается на полтора-два часа, зато лёгкий. 1 часть — прежний прогон целиком.
export const DEFAULT_FULL_CHECK_PARTS = 10;
export const MAX_FULL_CHECK_PARTS = 50;
export const DEFAULT_FULL_CHECK_PAUSE_MIN = 10;
export const MAX_FULL_CHECK_PAUSE_MIN = 240;

/** На сколько частей делится полный прогон: full_check_parts, целое от 1 до MAX_FULL_CHECK_PARTS. */
export function getFullCheckParts(db: DatabaseSync): number {
  const n = Number(getSetting(db, "full_check_parts"));
  return Number.isInteger(n) && n >= 1 && n <= MAX_FULL_CHECK_PARTS ? n : DEFAULT_FULL_CHECK_PARTS;
}

/** Пауза между частями, мс: full_check_pause_min — минуты от 0 до MAX_FULL_CHECK_PAUSE_MIN. */
export function getFullCheckPauseMs(db: DatabaseSync): number {
  const raw = getSetting(db, "full_check_pause_min");
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  const min = Number.isFinite(n) && n >= 0 && n <= MAX_FULL_CHECK_PAUSE_MIN ? n : DEFAULT_FULL_CHECK_PAUSE_MIN;
  return Math.round(min * 60_000);
}

/** Команда части k из parts; одна часть — прежний FULL_CHECK_COMMAND. */
export function fullCheckPartCommand(part: number, parts: number): string {
  if (parts <= 1) return FULL_CHECK_COMMAND;
  return `test ! -f app/package.json || (cd app && { [ node_modules/.package-lock.json -nt package-lock.json ] || npm ci --silent; } && npm run test:part -- ${part}/${parts})`;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Полный прогон по частям: части идут по одной, между ними пауза. Упавшая часть не останавливает остальные —
 * задача на починку получает все упавшие тесты сразу. В выводе — какая часть упала и как её повторить.
 */
export async function runFullCheckParts(o: {
  parts: number;
  pauseMs: number;
  runPart: (part: number) => Promise<CheckResult>;
  sleep?: (ms: number) => Promise<void>;
}): Promise<CheckResult> {
  const sleep = o.sleep ?? wait;
  const failed: string[] = [];
  const outputs: string[] = [];
  let ran = false;
  for (let k = 1; k <= o.parts; k++) {
    if (k > 1 && o.pauseMs > 0) await sleep(o.pauseMs);
    const r = await o.runPart(k);
    if (!r.skipped) ran = true;
    if (r.ok) continue;
    failed.push(...(r.failed ?? []));
    outputs.push(o.parts > 1 ? `часть ${k}/${o.parts} (повторить: cd app && npm run test:part -- ${k}/${o.parts}):\n${r.output}` : r.output);
  }
  const ok = outputs.length === 0;
  return { ok, skipped: ok && !ran, output: outputs.join("\n\n"), ...(failed.length ? { failed } : {}) };
}

/** Раз в сколько слияний идёт полный прогон: full_check_every, целое от 0 (0 — выключен). */
export function getFullCheckEvery(db: DatabaseSync): number {
  const raw = getSetting(db, "full_check_every");
  if (raw === undefined || raw.trim() === "") return DEFAULT_FULL_CHECK_EVERY;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && !Object.is(n, -0) ? n : DEFAULT_FULL_CHECK_EVERY;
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

// Перепроверка при слиянии: задача прошла проверку при done на дереве своей ветки, а main с её базы ушёл вперёд.
// Если правки main не задевают файлы задачи, conflict_zones проекта и package*.json — проверку не повторяем.

/** Что main сделал с базы задачи по сравнению с её веткой; dir — копия слияния, HEAD — коммит слияния. */
export interface MainOverlap {
  /** Дерево ветки задачи (HEAD^2): по нему видно, прошла ли проверка при done. */
  taskTree: string;
  /** Сколько файлов изменил main с базы задачи. */
  mainFiles: number;
  /** Правки main, из-за которых нужна перепроверка, с пометкой почему. */
  hits: string[];
}

const DEPS_FILES = new Set(["package.json", "package-lock.json"]);

async function changedFiles(dir: string, from: string, to: string): Promise<string[] | null> {
  const r = await git(dir, ["diff", "--name-only", "--no-renames", "-z", from, to]);
  return r.code === 0 ? r.stdout.split("\0").filter((f) => f !== "") : null;
}

/**
 * Сравнить правки main и задачи в слитой копии: база — merge-base HEAD^1 (main) и HEAD^2 (ветка задачи).
 * null — сравнить нельзя (не коммит слияния, нет git): тогда проверяем как раньше.
 */
export async function mainOverlap(dir: string, conflictZones: readonly string[]): Promise<MainOverlap | null> {
  const revs = await git(dir, ["rev-parse", "HEAD^1", "HEAD^2", "HEAD^2^{tree}"]);
  if (revs.code !== 0) return null;
  const [main, task, taskTree] = revs.stdout.trim().split("\n");
  if (!main || !task || !taskTree) return null;
  const mb = await git(dir, ["merge-base", main, task]);
  const base = mb.code === 0 ? mb.stdout.trim() : "";
  if (base === "") return null;
  const mainChanged = await changedFiles(dir, base, main);
  const taskChanged = await changedFiles(dir, base, task);
  if (!mainChanged || !taskChanged) return null;
  const mine = new Set(taskChanged);
  const inZone = compileZoneMatcher(conflictZones);
  const hits: string[] = [];
  for (const f of mainChanged) {
    const why: string[] = [];
    if (mine.has(f)) why.push("файл задачи");
    if (inZone(f)) why.push("conflict_zones");
    if (DEPS_FILES.has(f.slice(f.lastIndexOf("/") + 1))) why.push("зависимости");
    if (why.length) hits.push(`${f} (${why.join(", ")})`);
  }
  return { taskTree, mainFiles: mainChanged.length, hits };
}

/** Длительность для журнала: «12 с», «3 мин 5 с». */
export function durationText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} с` : `${Math.floor(s / 60)} мин ${s % 60} с`;
}

const HITS_SHOWN = 5;

/** Заметка о перепроверке: почему она шла, чем кончилась и сколько длилась. */
export function recheckNote(why: string, ok: boolean, ms: number): string {
  return `перепроверка: ${why} — проверка при слиянии ${ok ? "прошла" : "не прошла"} за ${durationText(ms)}`;
}

/** Причина перепроверки из пересечений: первые HITS_SHOWN, остальное числом. */
export function hitsText(hits: string[]): string {
  const more = hits.length - HITS_SHOWN;
  return `main задел ${hits.slice(0, HITS_SHOWN).join(", ")}${more > 0 ? ` и ещё ${more}` : ""}`;
}

/** Заметка о пропущенной перепроверке. */
export function skipNote(mainFiles: number): string {
  return `перепроверка пропущена: правки main не пересекаются (файлов в main с базы задачи: ${mainFiles}; проверка при done прошла)`;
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
    "Полный прогон тестов на основной ветке упал. Найти причину и починить; если сбой случайный (таймаут, нагрузка) — стабилизировать тест. Прогон идёт частями: упавшая часть и команда её повтора — в выводе ниже.",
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
