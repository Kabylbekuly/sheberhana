import type { TreeFile } from "@sheberhana/shared";
import { language, plural as pluralForm, t } from "@/i18n";

export type TreeLayer = "now" | "history" | "zones" | "size";

/** Порог числа строк, выше которого файл подсвечивается предупреждением в слое «Размер». */
export const LARGE_FILE_LINES = 500;

export interface DirStats {
  /** Всего файлов в поддереве. */
  fileCount: number;
  /** Сколько файлов держат активные задачи (`now.active.length > 0`). */
  activeFiles: number;
  /** Сколько файлов запланированы в новых задачах (`now.new.length > 0`). */
  newFiles: number;
  /** Сколько раз влитые задачи меняли файлы в папке (сумма `history.count`). */
  historyChanges: number;
  /** Максимум `history.count` среди файлов поддерева. */
  maxHistory: number;
  /** Файлов в конфликтных зонах. */
  conflictFiles: number;
  /** Файлов в зонах «только дописывать». */
  appendOnlyFiles: number;
  /** Сумма строк текстовых файлов поддерева. */
  totalLines: number;
  /** Файлов длиннее `LARGE_FILE_LINES` строк. */
  largeFiles: number;
}

export interface DirNode {
  kind: "dir";
  name: string;
  /** Путь папки без `/` на конце (`app/web/src`). */
  path: string;
  /** Путь для scope с `/` на конце (`app/web/src/`). */
  scopePath: string;
  dirs: DirNode[];
  files: FileNode[];
  stats: DirStats;
}

export interface FileNode {
  kind: "file";
  name: string;
  path: string;
  file: TreeFile;
}

export interface TreeRoot {
  dirs: DirNode[];
  files: FileNode[];
  stats: DirStats;
  maxHistory: number;
}

export type VisibleRow =
  | { kind: "dir"; depth: number; node: DirNode }
  | { kind: "file"; depth: number; node: FileNode };

function emptyStats(): DirStats {
  return {
    fileCount: 0,
    activeFiles: 0,
    newFiles: 0,
    historyChanges: 0,
    maxHistory: 0,
    conflictFiles: 0,
    appendOnlyFiles: 0,
    totalLines: 0,
    largeFiles: 0,
  };
}

function addFileStats(stats: DirStats, file: TreeFile): void {
  stats.fileCount += 1;
  if (file.now.active.length > 0) stats.activeFiles += 1;
  if (file.now.new.length > 0) stats.newFiles += 1;
  stats.historyChanges += file.history.count;
  if (file.history.count > stats.maxHistory) stats.maxHistory = file.history.count;
  if (file.zones.includes("conflict_zone")) stats.conflictFiles += 1;
  if (file.zones.includes("append_only")) stats.appendOnlyFiles += 1;
  if (file.lines !== null) {
    stats.totalLines += file.lines;
    if (file.lines > LARGE_FILE_LINES) stats.largeFiles += 1;
  }
}

function mergeStats(target: DirStats, child: DirStats): void {
  target.fileCount += child.fileCount;
  target.activeFiles += child.activeFiles;
  target.newFiles += child.newFiles;
  target.historyChanges += child.historyChanges;
  if (child.maxHistory > target.maxHistory) target.maxHistory = child.maxHistory;
  target.conflictFiles += child.conflictFiles;
  target.appendOnlyFiles += child.appendOnlyFiles;
  target.totalLines += child.totalLines;
  target.largeFiles += child.largeFiles;
}

interface MutableDir {
  name: string;
  path: string;
  dirMap: Map<string, MutableDir>;
  files: FileNode[];
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "en");

function finalizeDir(m: MutableDir): DirNode {
  const dirs = [...m.dirMap.values()].map(finalizeDir).sort(byName);
  const files = m.files.slice().sort(byName);
  const stats = emptyStats();
  for (const d of dirs) mergeStats(stats, d.stats);
  for (const f of files) addFileStats(stats, f.file);
  return {
    kind: "dir",
    name: m.name,
    path: m.path,
    scopePath: `${m.path}/`,
    dirs,
    files,
    stats,
  };
}

/** Собрать дерево папок и файлов из плоского списка ответа сервиса за один проход. */
export function buildTree(files: readonly TreeFile[]): TreeRoot {
  const root: MutableDir = { name: "", path: "", dirMap: new Map(), files: [] };

  for (const file of files) {
    const parts = file.path.split("/");
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      let next = cur.dirMap.get(seg);
      if (!next) {
        const dirPath = cur.path ? `${cur.path}/${seg}` : seg;
        next = { name: seg, path: dirPath, dirMap: new Map(), files: [] };
        cur.dirMap.set(seg, next);
      }
      cur = next;
    }
    const name = parts[parts.length - 1] ?? file.path;
    cur.files.push({ kind: "file", name, path: file.path, file });
  }

  const dirs = [...root.dirMap.values()].map(finalizeDir).sort(byName);
  const rootFiles = root.files.slice().sort(byName);
  const stats = emptyStats();
  for (const d of dirs) mergeStats(stats, d.stats);
  for (const f of rootFiles) addFileStats(stats, f.file);
  return { dirs, files: rootFiles, stats, maxHistory: stats.maxHistory };
}

function filterDir(dir: DirNode, needle: string): DirNode | null {
  const dirs: DirNode[] = [];
  for (const child of dir.dirs) {
    const kept = filterDir(child, needle);
    if (kept) dirs.push(kept);
  }
  const files = dir.files.filter((f) => f.path.toLowerCase().includes(needle));
  if (dirs.length === 0 && files.length === 0) return null;
  const stats = emptyStats();
  for (const d of dirs) mergeStats(stats, d.stats);
  for (const f of files) addFileStats(stats, f.file);
  return { ...dir, dirs, files, stats };
}

/** Отфильтровать дерево по подстроке пути (без учёта регистра), сохраняя общую шкалу тепловой карты. */
export function filterTree(root: TreeRoot, rawQuery: string): TreeRoot {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return root;
  const dirs: DirNode[] = [];
  for (const d of root.dirs) {
    const kept = filterDir(d, needle);
    if (kept) dirs.push(kept);
  }
  const files = root.files.filter((f) => f.path.toLowerCase().includes(needle));
  const stats = emptyStats();
  for (const d of dirs) mergeStats(stats, d.stats);
  for (const f of files) addFileStats(stats, f.file);
  return { dirs, files, stats, maxHistory: root.maxHistory };
}

/**
 * Развернуть только видимые строки дерева: свёрнутые папки в обход не попадают,
 * поэтому дерево на тысячи файлов рисуется по требованию.
 */
export function flattenVisible(
  root: TreeRoot,
  expanded: ReadonlySet<string>,
  expandAll: boolean,
): VisibleRow[] {
  const out: VisibleRow[] = [];
  const walk = (dirs: readonly DirNode[], files: readonly FileNode[], depth: number) => {
    for (const dir of dirs) {
      out.push({ kind: "dir", depth, node: dir });
      if (expandAll || expanded.has(dir.path)) {
        walk(dir.dirs, dir.files, depth + 1);
      }
    }
    for (const file of files) {
      out.push({ kind: "file", depth, node: file });
    }
  };
  walk(root.dirs, root.files, 0);
  return out;
}

/** Уровень тепловой заливки (0..4) по числу влитых задач относительно самого «горячего» файла. */
export function heatLevel(count: number, maxHistory: number): 0 | 1 | 2 | 3 | 4 {
  if (count <= 0 || maxHistory <= 0) return 0;
  const ratio = count / maxHistory;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

/** Покрыт ли путь уже выбранной родительской папкой (хранятся с `/` на конце). */
export function isCoveredBySelected(path: string, selected: ReadonlySet<string>): boolean {
  for (const s of selected) {
    if (s.endsWith("/") && path !== s && path.startsWith(s)) return true;
  }
  return false;
}

/** Есть ли внутри папки (не считая её саму) выбранные файлы или подпапки. */
export function hasSelectedDescendant(dirScopePath: string, selected: ReadonlySet<string>): boolean {
  for (const s of selected) {
    if (s !== dirScopePath && s.startsWith(dirScopePath)) return true;
  }
  return false;
}

/**
 * Переключить выбор файла или папки (`scopePath` папки заканчивается на `/`).
 * При выборе папки её уже отмеченные потомки поглощаются, чтобы в `scope` не было дублей.
 */
export function toggleSelection(selected: ReadonlySet<string>, scopePath: string, isDir: boolean): Set<string> {
  const next = new Set(selected);
  if (next.has(scopePath)) {
    next.delete(scopePath);
    return next;
  }
  if (isCoveredBySelected(scopePath, next)) return next;
  if (isDir) {
    for (const existing of [...next]) {
      if (existing.startsWith(scopePath)) next.delete(existing);
    }
  }
  next.add(scopePath);
  return next;
}

/** Адрес формы новой задачи с предзаполненным `?scope=…` из отмеченных путей. */
export function buildNewTaskUrl(pid: number, selected: ReadonlySet<string>): string {
  const sorted = [...selected].sort((a, b) => a.localeCompare(b, "en"));
  const params = new URLSearchParams();
  for (const p of sorted) params.append("scope", p);
  const qs = params.toString();
  return qs ? `/p/${pid}/tasks/new?${qs}` : `/p/${pid}/tasks/new`;
}

/** Форма слова для числа: по-русски три формы, по-английски — из словаря (`@/i18n`). */
export function plural(n: number, one: string, few: string, many: string): string {
  return pluralForm(n, one, few, many);
}

/** Дробное число с разделителем языка: по-русски запятая, по-английски точка. */
function fixed(value: number, digits: number): string {
  const s = value.toFixed(digits);
  return language() === "en" ? s : s.replace(".", ",");
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return t("{n} Б", { n: bytes });
  if (bytes < 1024 * 1024) return t("{n} КБ", { n: fixed(bytes / 1024, bytes < 10 * 1024 ? 1 : 0) });
  return t("{n} МБ", { n: fixed(bytes / (1024 * 1024), 1) });
}

/** Короткая дата из ISO-строки (`2026-11-30T10:00:00Z` → `30.11.2026`). */
export function formatIsoDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}.${mm}.${d.getFullYear()}`;
}
