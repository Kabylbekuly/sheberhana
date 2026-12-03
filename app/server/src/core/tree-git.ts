import fs from "node:fs";
import path from "node:path";
import { TREE_LINE_COUNT_MAX_BYTES } from "@sheberhana/shared";
import { BoardError } from "./errors.ts";

// Разбор вывода git (ls-tree, grep, log), проверка пути файла дерева и быстрое чтение SHA веток с диска.

const HEX_SHA_RE = /^[0-9a-f]{40,64}$/i;
const MERGE_TASK_RE = /^Merge task\/([^\s:]+)(?::\s*(.*))?$/;

export interface GitTreeEntry {
  path: string;
  size: number;
  isSymlink: boolean;
}

export interface GitHistoryEntry {
  id: string;
  title: string;
  merged_at: string;
}

/** Проверка относительного пути для GET /api/projects/:pid/tree/file?path=… */
export function validateTreeFilePath(repoPath: string, raw: unknown): string {
  if (typeof raw !== "string") throw new BoardError("bad_request", "Не указан параметр path");
  const p = raw.trim();
  if (p === "") throw new BoardError("bad_request", "Пустой путь файла");
  if (p.startsWith("/") || p.includes("\\") || p.includes("\0")) {
    throw new BoardError("bad_request", "Путь должен быть относительным внутри репозитория");
  }
  for (const part of p.split("/")) {
    if (part === "" || part === "." || part === ".." || part === ".git") {
      throw new BoardError("bad_request", `Недопустимый путь файла: ${p}`);
    }
  }
  const root = path.resolve(repoPath);
  const resolved = path.resolve(root, p);
  if (resolved === root || !resolved.startsWith(root + path.sep)) {
    throw new BoardError("bad_request", "Путь выходит за пределы репозитория");
  }
  return p;
}

/** Разбор вывода `git ls-tree -r -l -z <sha>`: оставляем только blob-файлы. */
export function parseLsTree(stdout: string): GitTreeEntry[] {
  const out: GitTreeEntry[] = [];
  for (const raw of stdout.split("\0")) {
    if (raw === "") continue;
    const tab = raw.indexOf("\t");
    if (tab < 0) continue;
    const meta = raw.slice(0, tab);
    const filePath = raw.slice(tab + 1);
    if (filePath === "") continue;
    const m = /^(\d+)\s+(\w+)\s+[0-9a-f]+\s+(\d+|-)$/.exec(meta);
    if (!m || m[2] !== "blob") continue;
    const size = m[3] === "-" ? 0 : Number(m[3]);
    out.push({ path: filePath, size, isSymlink: m[1] === "120000" });
  }
  return out;
}

/** Разбор вывода `git grep --no-color -I -F -c -z -e "" <sha>`. */
export function parseGrepLineCounts(stdout: string, sha: string): Map<string, number> {
  const counts = new Map<string, number>();
  const prefix = `${sha}:`;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith(prefix)) continue;
    const nul = line.lastIndexOf("\0");
    if (nul < prefix.length) continue;
    const filePath = line.slice(prefix.length, nul);
    const n = Number(line.slice(nul + 1));
    if (Number.isInteger(n) && n >= 0) counts.set(filePath, n);
  }
  return counts;
}

/** Разбор вывода `git log --first-parent -m --no-renames --name-only -z --format=%x1e%cI%x1f%s <sha>`. */
export function parseMergeHistory(stdout: string): Map<string, GitHistoryEntry[]> {
  const byFile = new Map<string, GitHistoryEntry[]>();
  const seenByFile = new Map<string, Set<string>>();
  let current: GitHistoryEntry | null = null;
  let expectingFirstFile = false;

  for (const raw of stdout.split("\0")) {
    if (raw === "") continue;
    const headerStart = raw.startsWith("\x1e") ? 1 : raw.startsWith("\n\x1e") ? 2 : -1;
    if (headerStart >= 0) {
      const sep = raw.indexOf("\x1f", headerStart);
      if (sep < 0) {
        current = null;
        expectingFirstFile = false;
        continue;
      }
      const merged_at = raw.slice(headerStart, sep);
      const subject = raw.slice(sep + 1);
      const m = MERGE_TASK_RE.exec(subject);
      current = m ? { id: m[1]!, title: (m[2] ?? "").trim(), merged_at } : null;
      expectingFirstFile = true;
      continue;
    }
    const filePath = expectingFirstFile && raw.startsWith("\n") ? raw.slice(1) : raw;
    expectingFirstFile = false;
    if (!current || filePath === "") continue;
    let seen = seenByFile.get(filePath);
    if (!seen) {
      seen = new Set();
      seenByFile.set(filePath, seen);
    }
    if (seen.has(current.id)) continue;
    seen.add(current.id);
    let list = byFile.get(filePath);
    if (!list) {
      list = [];
      byFile.set(filePath, list);
    }
    list.push(current);
  }
  return byFile;
}

export function lineCountOf(entry: GitTreeEntry, grepCounts: Map<string, number>): number | null {
  if (entry.isSymlink || entry.size > TREE_LINE_COUNT_MAX_BYTES) return null;
  if (entry.size === 0) return 0;
  return grepCounts.get(entry.path) ?? null;
}

/** Общая папка .git (обычный репозиторий или worktree); не найдена — null. */
export function resolveCommonGitDir(repo: string): string | null {
  const dotGit = path.join(repo, ".git");
  let st: fs.Stats;
  try {
    st = fs.statSync(dotGit);
  } catch {
    return null;
  }
  if (st.isDirectory()) return dotGit;
  if (!st.isFile()) return null;
  try {
    const content = fs.readFileSync(dotGit, "utf8");
    const m = /^gitdir:\s*(.+)$/m.exec(content);
    if (!m) return null;
    const gitDir = path.resolve(repo, m[1]!.trim());
    const commonFile = path.join(gitDir, "commondir");
    if (fs.existsSync(commonFile)) {
      const rel = fs.readFileSync(commonFile, "utf8").trim();
      if (rel !== "") return path.resolve(gitDir, rel);
    }
    return gitDir;
  } catch {
    return null;
  }
}

/** Чтение SHA ссылки прямо из .git/refs или packed-refs без запуска git (для быстрой проверки кэша). */
export function readRefFromDisk(commonDir: string, refName: string, depth = 0): string | null {
  if (depth > 5) return null;
  const loose = path.join(commonDir, refName);
  const base = path.resolve(commonDir);
  if (!path.resolve(loose).startsWith(base + path.sep)) return null;
  try {
    const val = fs.readFileSync(loose, "utf8").trim();
    if (HEX_SHA_RE.test(val)) return val.toLowerCase();
    if (val.startsWith("ref:")) return readRefFromDisk(commonDir, val.slice(4).trim(), depth + 1);
    return null;
  } catch {
    // loose-ссылки нет — проверим packed-refs
  }
  try {
    const packed = fs.readFileSync(path.join(commonDir, "packed-refs"), "utf8");
    for (const line of packed.split("\n")) {
      if (line === "" || line.startsWith("#") || line.startsWith("^")) continue;
      const sp = line.indexOf(" ");
      if (sp < 0) continue;
      const sha = line.slice(0, sp);
      const name = line.slice(sp + 1).trim();
      if (name === refName && HEX_SHA_RE.test(sha)) return sha.toLowerCase();
    }
  } catch {
    // packed-refs нет
  }
  return null;
}

export function resolveBranchShaFast(repo: string, branch: string): string | null {
  const commonDir = resolveCommonGitDir(repo);
  if (!commonDir) return null;
  return readRefFromDisk(commonDir, `refs/heads/${branch}`);
}
