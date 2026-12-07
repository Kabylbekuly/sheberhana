import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { TREE_MAX_FILES } from "@sheberhana/shared";
import type {
  Project,
  ProjectTree,
  Task,
  TreeFile,
  TreeFileDetail,
  TreeFileHistoryTask,
  TreeFileTask,
  TreeNowTask,
  TreeZone,
} from "@sheberhana/shared";
import { listTasks } from "../db/tasks.ts";
import { git } from "../git/exec.ts";
import { BoardError } from "./errors.ts";
import { isFreeScope, isMerged, scopesOverlap } from "./rules.ts";
import {
  lineCountOf,
  parseGrepLineCounts,
  parseLsTree,
  parseMergeHistory,
  resolveBranchShaFast,
  validateTreeFilePath,
  type GitHistoryEntry,
} from "./tree-git.ts";
import { safeBranch } from "./workflow.ts";

// Разбор вывода git и чтение ссылок с диска вынесены в tree-git.ts; реэкспорт сохраняет прежний вход.
export {
  parseGrepLineCounts,
  parseLsTree,
  parseMergeHistory,
  validateTreeFilePath,
  type GitHistoryEntry,
  type GitTreeEntry,
} from "./tree-git.ts";

// Дерево файлов основной ветки проекта со слоями (SPR-40-SERVER-TREE):
// размер и число строк, текущая занятость по scope (через scopesOverlap/isMerged из core/rules.ts),
// история влитых задач по коммитам «Merge task/<ID>: …» и зоны conflict_zones / append_only.

const GIT_TIMEOUT_MS = 60_000;
const CACHE_LIMIT = 64;

export type GitRunner = typeof git;

export interface TreeServiceOpts {
  runGit?: GitRunner;
  maxFiles?: number;
}

interface GitFileInfo {
  path: string;
  size: number;
  lines: number | null;
}

interface GitSnapshot {
  sha: string;
  total: number;
  truncated: boolean;
  files: GitFileInfo[];
  byPath: Map<string, GitFileInfo>;
  historyByFile: Map<string, GitHistoryEntry[]>;
}

interface CachedTree {
  branch: string;
  sha: string;
  stateSig: string;
  tree: ProjectTree;
}

function escapeRe(s: string): string {
  return s.replace(/[.+?^$()|[\]{}\\]/g, "\\$&");
}

function normPattern(p: string): string {
  return p.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
}

type PathMatcher = (filePath: string) => boolean;

/** Совпадение пути с зонами проекта (conflict_zones, append_only): каталог, файл или шаблон со «*». */
export function compileZoneMatcher(patterns: readonly string[]): PathMatcher {
  const rules: PathMatcher[] = [];
  for (const raw of patterns) {
    const r = normPattern(raw);
    if (r === "") continue;
    if (!r.includes("*")) {
      const clean = r.replace(/\/+$/, "");
      const dirPrefix = clean + "/";
      rules.push((file) => file === clean || file.startsWith(dirPrefix));
    } else {
      const glob = r.replace(/\/+$/, "");
      const re = new RegExp("^" + glob.split("*").map(escapeRe).join(".*") + "(/.*)?$");
      const matchBasename = !glob.includes("/");
      rules.push((file) => re.test(file) || (matchBasename && re.test(file.slice(file.lastIndexOf("/") + 1))));
    }
  }
  if (rules.length === 0) return () => false;
  return (filePath: string) => rules.some((fn) => fn(filePath));
}

function zonesOf(filePath: string, matchConflict: PathMatcher, matchAppendOnly: PathMatcher): TreeZone[] {
  const out: TreeZone[] = [];
  if (matchConflict(filePath)) out.push("conflict_zone");
  if (matchAppendOnly(filePath)) out.push("append_only");
  return out;
}

const ACTIVE_STATUS_RANK: Record<string, number> = { work: 0, review: 1, done: 2 };

function isHoldingTask(t: Task): boolean {
  return t.status === "work" || t.status === "review" || (t.status === "done" && !isMerged(t));
}

function splitNowTasks(tasks: readonly Task[]): { active: Task[]; queued: Task[] } {
  const active: Task[] = [];
  const queued: Task[] = [];
  for (const t of tasks) {
    if (isFreeScope(t.scope)) continue;
    if (isHoldingTask(t)) active.push(t);
    else if (t.status === "new") queued.push(t);
  }
  active.sort((a, b) => (ACTIVE_STATUS_RANK[a.status] ?? 9) - (ACTIVE_STATUS_RANK[b.status] ?? 9));
  return { active, queued };
}

function toNowTask(t: Task): TreeNowTask {
  return t.owner ? { id: t.id, status: t.status, owner: t.owner } : { id: t.id, status: t.status };
}

function toFileTask(t: Task): TreeFileTask {
  return t.owner
    ? { id: t.id, title: t.title, status: t.status, owner: t.owner }
    : { id: t.id, title: t.title, status: t.status };
}

/** Подпись состояния задач и зон проекта для кэша (учитывает и правки в ту же минуту). */
function computeStateSignature(db: DatabaseSync, project: Project): string {
  const rows = db
    .prepare("SELECT id, status, owner, merged, scope, updated FROM tasks WHERE project_id = ? ORDER BY id")
    .all(project.id) as {
    id: string;
    status: string;
    owner: string | null;
    merged: string | null;
    scope: string;
    updated: string;
  }[];
  let maxUpdated = "";
  const activeParts: string[] = [];
  for (const r of rows) {
    if (r.updated > maxUpdated) maxUpdated = r.updated;
    const relevant =
      r.status === "new" ||
      r.status === "work" ||
      r.status === "review" ||
      (r.status === "done" && (r.merged === null || r.merged === ""));
    if (relevant) {
      activeParts.push(`${r.id}\x1f${r.status}\x1f${r.owner ?? ""}\x1f${r.scope}\x1f${r.updated}`);
    }
  }
  const zones = JSON.stringify([project.conflict_zones, project.append_only ?? []]);
  return `${rows.length}\x1e${maxUpdated}\x1e${zones}\x1e${activeParts.join("\x1d")}`;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= CACHE_LIMIT) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(key, value);
}

export interface TreeService {
  getTree(db: DatabaseSync, project: Project): Promise<ProjectTree>;
  getFile(db: DatabaseSync, project: Project, rawPath: unknown): Promise<TreeFileDetail>;
  clearCache(): void;
}

export function createTreeService(opts: TreeServiceOpts = {}): TreeService {
  const runGit = opts.runGit ?? git;
  const maxFiles = opts.maxFiles ?? TREE_MAX_FILES;
  const gitCache = new Map<string, GitSnapshot>();
  const treeCache = new Map<number, CachedTree>();
  const inflight = new Map<string, Promise<GitSnapshot>>();

  function ensureProjectDir(project: Project): string {
    let branch: string;
    try {
      branch = safeBranch(project.main_branch);
    } catch (e) {
      throw new BoardError("bad_request", e instanceof Error ? e.message : String(e));
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(project.path);
    } catch {
      throw new BoardError("bad_request", `Папка проекта не найдена: ${project.path}`);
    }
    if (!st.isDirectory()) throw new BoardError("bad_request", `Путь проекта не является папкой: ${project.path}`);
    return branch;
  }

  async function resolveBranchSha(repo: string, branch: string): Promise<string | null> {
    const fast = resolveBranchShaFast(repo, branch);
    if (fast !== null) return fast;

    const dir = await runGit(repo, ["rev-parse", "--git-dir"], { timeoutMs: GIT_TIMEOUT_MS });
    if (dir.code !== 0) {
      throw new BoardError("bad_request", `Папка проекта не является git-репозиторием: ${repo}`);
    }
    const ref = await runGit(repo, ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`], {
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (ref.code === 1 && !ref.timedOut && !ref.aborted && ref.stdout.trim() === "" && ref.stderr.trim() === "") {
      return null;
    }
    if (ref.code !== 0) {
      throw new Error(ref.stderr.trim() || `git rev-parse ${branch}: код ${ref.code}`);
    }
    return ref.stdout.trim().toLowerCase();
  }

  async function loadGitSnapshot(repo: string, branch: string, sha: string): Promise<GitSnapshot> {
    const cacheKey = `${repo}\0${branch}`;
    const cached = gitCache.get(cacheKey);
    if (cached && cached.sha === sha) return cached;

    const flightKey = `${cacheKey}\0${sha}`;
    const existing = inflight.get(flightKey);
    if (existing) return existing;

    const promise = (async (): Promise<GitSnapshot> => {
      const [lsRes, grepRes, logRes] = await Promise.all([
        runGit(repo, ["ls-tree", "-r", "-l", "-z", sha], { timeoutMs: GIT_TIMEOUT_MS }),
        runGit(repo, ["grep", "--no-color", "-I", "-F", "-c", "-z", "-e", "", sha], { timeoutMs: GIT_TIMEOUT_MS }),
        runGit(
          repo,
          ["log", "--first-parent", "-m", "--no-renames", "--name-only", "-z", "--format=%x1e%cI%x1f%s", sha],
          { timeoutMs: GIT_TIMEOUT_MS },
        ),
      ]);

      if (lsRes.code !== 0) throw new Error(lsRes.stderr.trim() || `git ls-tree: код ${lsRes.code}`);
      const grepEmpty = grepRes.code === 1 && !grepRes.timedOut && !grepRes.aborted && grepRes.stdout === "" && grepRes.stderr === "";
      if (grepRes.code !== 0 && !grepEmpty) throw new Error(grepRes.stderr.trim() || `git grep: код ${grepRes.code}`);
      if (logRes.code !== 0) throw new Error(logRes.stderr.trim() || `git log: код ${logRes.code}`);

      const allEntries = parseLsTree(lsRes.stdout);
      const grepCounts = grepEmpty ? new Map<string, number>() : parseGrepLineCounts(grepRes.stdout, sha);
      const historyByFile = parseMergeHistory(logRes.stdout);

      const total = allEntries.length;
      const truncated = total > maxFiles;
      const byPath = new Map<string, GitFileInfo>();
      const files: GitFileInfo[] = [];

      for (let i = 0; i < allEntries.length; i++) {
        const entry = allEntries[i]!;
        const info: GitFileInfo = {
          path: entry.path,
          size: entry.size,
          lines: lineCountOf(entry, grepCounts),
        };
        byPath.set(info.path, info);
        if (i < maxFiles) files.push(info);
      }

      const snap: GitSnapshot = { sha, total, truncated, files, byPath, historyByFile };
      setBounded(gitCache, cacheKey, snap);
      return snap;
    })();

    inflight.set(flightKey, promise);
    try {
      return await promise;
    } finally {
      inflight.delete(flightKey);
    }
  }

  async function getTree(db: DatabaseSync, project: Project): Promise<ProjectTree> {
    const branch = ensureProjectDir(project);
    const sha = await resolveBranchSha(project.path, branch);
    if (sha === null) {
      return { branch, sha: "", truncated: false, total: 0, files: [] };
    }

    const stateSig = computeStateSignature(db, project);
    const cached = treeCache.get(project.id);
    if (cached && cached.branch === branch && cached.sha === sha && cached.stateSig === stateSig) {
      return cached.tree;
    }

    const snap = await loadGitSnapshot(project.path, branch, sha);
    const tasks = listTasks(db, project.id);
    const { active, queued } = splitNowTasks(tasks);
    const matchConflict = compileZoneMatcher(project.conflict_zones);
    const matchAppendOnly = compileZoneMatcher(project.append_only ?? []);

    const files: TreeFile[] = snap.files.map((f) => {
      const activeHits = active.length > 0 ? active.filter((t) => scopesOverlap([f.path], t.scope)).map(toNowTask) : [];
      const newHits = queued.length > 0 ? queued.filter((t) => scopesOverlap([f.path], t.scope)).map(toNowTask) : [];
      const hist = snap.historyByFile.get(f.path);
      return {
        path: f.path,
        size: f.size,
        lines: f.lines,
        now: { active: activeHits, new: newHits },
        history: hist && hist.length > 0 ? { count: hist.length, last: hist[0]!.merged_at } : { count: 0, last: null },
        zones: zonesOf(f.path, matchConflict, matchAppendOnly),
      };
    });

    const tree: ProjectTree = {
      branch,
      sha: snap.sha,
      truncated: snap.truncated,
      total: snap.total,
      files,
    };
    setBounded(treeCache, project.id, { branch, sha, stateSig, tree });
    return tree;
  }

  async function getFile(db: DatabaseSync, project: Project, rawPath: unknown): Promise<TreeFileDetail> {
    const branch = ensureProjectDir(project);
    const filePath = validateTreeFilePath(project.path, rawPath);
    const sha = await resolveBranchSha(project.path, branch);

    const tasks = listTasks(db, project.id);
    const taskById = new Map(tasks.map((t) => [t.id, t]));
    const { active, queued } = splitNowTasks(tasks);
    const matchConflict = compileZoneMatcher(project.conflict_zones);
    const matchAppendOnly = compileZoneMatcher(project.append_only ?? []);

    const activeHits = active.filter((t) => scopesOverlap([filePath], t.scope)).map(toFileTask);
    const newHits = queued.filter((t) => scopesOverlap([filePath], t.scope)).map(toFileTask);
    const zones = zonesOf(filePath, matchConflict, matchAppendOnly);

    if (sha === null) {
      return {
        path: filePath,
        exists: false,
        size: null,
        lines: null,
        zones,
        now: { active: activeHits, new: newHits },
        history: [],
      };
    }

    const snap = await loadGitSnapshot(project.path, branch, sha);
    const info = snap.byPath.get(filePath);
    const gitHistory = snap.historyByFile.get(filePath) ?? [];
    const history: TreeFileHistoryTask[] = gitHistory.map((h) => {
      const dbTask = taskById.get(h.id);
      return {
        id: h.id,
        title: dbTask?.title || h.title || h.id,
        merged_at: h.merged_at,
        status: dbTask ? dbTask.status : null,
      };
    });

    return {
      path: filePath,
      exists: info !== undefined,
      size: info ? info.size : null,
      lines: info ? info.lines : null,
      zones,
      now: { active: activeHits, new: newHits },
      history,
    };
  }

  function clearCache(): void {
    gitCache.clear();
    treeCache.clear();
  }

  return { getTree, getFile, clearCache };
}
