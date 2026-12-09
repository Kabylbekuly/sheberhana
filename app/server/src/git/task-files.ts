import fs from "node:fs";
import path from "node:path";
import { TASK_FILE_VIEW_MAX, TASK_TREE_DIR_MAX } from "@sheberhana/shared";
import type { TaskFileView, TaskTree, TaskTreeEntry } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { git } from "./exec.ts";
import { branchExists, taskWorktree } from "./worktree.ts";

// Дерево «Файлы» правой панели задачи — только чтение и только внутри рабочей копии задачи (или её ветки).
// Видны лишь файлы, которые видит git: отслеживаемые и новые, но не из .gitignore — .env, node_modules и прочее
// игнорируемое панель не отдаёт. Путь из запроса — относительный, без `..`; настоящий путь файла (после симлинков)
// обязан остаться внутри рабочей копии. Размер ответа ограничен (TASK_FILE_VIEW_MAX, TASK_TREE_DIR_MAX).

export type TaskFilesSource = { kind: "worktree"; dir: string } | { kind: "branch"; repo: string; ref: string } | { kind: "none" };

/** Из чего читать: рабочая копия задачи, если есть, иначе её ветка. */
export async function taskFilesSource(repo: string, id: string): Promise<TaskFilesSource> {
  const wt = taskWorktree(repo, id);
  if (fs.existsSync(path.join(wt, ".git"))) return { kind: "worktree", dir: wt };
  const branch = `task/${id}`;
  if (await branchExists(repo, branch)) return { kind: "branch", repo, ref: `refs/heads/${branch}` };
  return { kind: "none" };
}

/**
 * Путь из запроса: относительный, через `/`, без `..`, `.`, пустых частей, NUL и обратной косой черты.
 * `""` — корень (только для папки). Иначе — отказ bad_request.
 */
export function safeRelPath(raw: unknown, allowRoot = false): string {
  if (raw === undefined || raw === null || raw === "") {
    if (allowRoot) return "";
    throw new BoardError("bad_request", "path: укажите путь файла");
  }
  if (typeof raw !== "string") throw new BoardError("bad_request", "path: ожидается строка");
  const p = raw.replace(/\/+$/, "");
  if (p === "" && allowRoot) return "";
  const bad =
    p.length > 4096 ||
    p.includes("\0") ||
    p.includes("\\") ||
    p.startsWith("/") ||
    /^[a-zA-Z]:/.test(p) ||
    p.split("/").some((s) => s === "" || s === "." || s === "..");
  if (bad) throw new BoardError("bad_request", `путь вне рабочей копии задачи: ${raw.slice(0, 200)}`);
  return p;
}

/** Файлы, которые видит git (без игнорируемых), путями от корня через `/`. */
export async function listVisibleFiles(src: TaskFilesSource): Promise<string[]> {
  if (src.kind === "none") return [];
  const r =
    src.kind === "worktree"
      ? await git(src.dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
      : await git(src.repo, ["ls-tree", "-r", "-z", "--name-only", src.ref]);
  if (r.code !== 0) throw new BoardError("conflict", `git не смог перечислить файлы: ${r.stderr.trim().slice(0, 300)}`);
  return [...new Set(r.stdout.split("\0").filter((s) => s !== ""))];
}

/** Содержимое одной папки `dir` по списку файлов: сначала папки, потом файлы, по алфавиту. */
export function dirEntries(files: string[], dir: string, max = TASK_TREE_DIR_MAX): { entries: TaskTreeEntry[]; truncated: boolean } {
  const prefix = dir === "" ? "" : `${dir}/`;
  const dirs = new Set<string>();
  const plain = new Set<string>();
  for (const f of files) {
    if (!f.startsWith(prefix)) continue;
    const rest = f.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash < 0) plain.add(rest);
    else dirs.add(rest.slice(0, slash));
  }
  const byName = (a: string, b: string) => a.localeCompare(b);
  const all: TaskTreeEntry[] = [
    ...[...dirs].sort(byName).map((name): TaskTreeEntry => ({ name, path: prefix + name, kind: "dir" })),
    ...[...plain].sort(byName).map((name): TaskTreeEntry => ({ name, path: prefix + name, kind: "file" })),
  ];
  return { entries: all.slice(0, max), truncated: all.length > max };
}

export async function taskTree(src: TaskFilesSource, rawDir: unknown): Promise<TaskTree> {
  const dir = safeRelPath(rawDir, true);
  if (src.kind === "none") return { source: "none", dir, entries: [], truncated: false };
  const files = await listVisibleFiles(src);
  const { entries, truncated } = dirEntries(files, dir);
  if (dir !== "" && entries.length === 0) throw new BoardError("not_found", `нет папки ${dir}`);
  return { source: src.kind, dir, entries, truncated };
}

/** Похоже на двоичный: NUL в начале. */
const looksBinary = (buf: Buffer) => buf.subarray(0, 8000).includes(0);

/** Текст без оборванного на границе среза многобайтного символа. */
function decode(buf: Buffer): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(buf).replace(/�$/, "");
}

/** Файл задачи для просмотра: только видимый git файл, настоящий путь — внутри рабочей копии. */
export async function readTaskFile(src: TaskFilesSource, rawPath: unknown, max = TASK_FILE_VIEW_MAX): Promise<TaskFileView> {
  const rel = safeRelPath(rawPath);
  if (src.kind === "none") throw new BoardError("not_found", "у задачи нет ни рабочей копии, ни ветки");
  const files = await listVisibleFiles(src);
  if (!files.includes(rel)) throw new BoardError("not_found", `нет файла ${rel} (или он в .gitignore)`);

  if (src.kind === "branch") {
    const spec = `${src.ref}:${rel}`;
    const size = await git(src.repo, ["cat-file", "-s", spec]);
    if (size.code !== 0) throw new BoardError("not_found", `нет файла ${rel}`);
    const n = Number(size.stdout.trim());
    // больше 8 MiB не читаем вовсе: в панели всё равно только начало
    if (n > 8 * 1024 * 1024) return { path: rel, size: n, binary: false, content: "", truncated: true };
    const blob = await git(src.repo, ["cat-file", "blob", spec]);
    if (blob.code !== 0) throw new BoardError("not_found", `нет файла ${rel}`);
    const buf = Buffer.from(blob.stdout, "utf8");
    if (looksBinary(buf)) return { path: rel, size: n, binary: true, content: "", truncated: false };
    return { path: rel, size: n, binary: false, content: decode(buf.subarray(0, max)), truncated: buf.length > max };
  }

  const root = await fs.promises.realpath(src.dir);
  let real: string;
  try {
    real = await fs.promises.realpath(path.join(root, rel));
  } catch {
    throw new BoardError("not_found", `нет файла ${rel}`);
  }
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new BoardError("forbidden", `${rel} ведёт за пределы рабочей копии задачи`);
  }
  // настоящий путь уже без симлинков; O_NOFOLLOW — на случай подмены между проверкой и открытием
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    throw new BoardError("not_found", `нет файла ${rel}`);
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new BoardError("not_found", `${rel} — не файл`);
    const want = Math.min(st.size, max);
    const buf = Buffer.alloc(want);
    const { bytesRead } = await fh.read(buf, 0, want, 0);
    const head = buf.subarray(0, bytesRead);
    if (looksBinary(head)) return { path: rel, size: st.size, binary: true, content: "", truncated: false };
    return { path: rel, size: st.size, binary: false, content: decode(head), truncated: st.size > bytesRead };
  } finally {
    await fh.close();
  }
}
