import fs from "node:fs";
import type { DiffFile, TaskDiff } from "@sheberhana/shared";
import { git, gitOk } from "./exec.ts";
import { branchExists, taskWorktree } from "./worktree.ts";

export const PATCH_LIMIT = 512 * 1024;

const FLAGS = ["--no-color", "--no-ext-diff", "-M"];

function statusOf(code: string): DiffFile["status"] {
  switch (code[0]) {
    case "A":
      return "added";
    case "M":
      return "modified";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    default:
      return "other";
  }
}

type NameStatus = { path: string; old_path?: string; status: DiffFile["status"] };

// --name-status -z: "M\0path\0", у переименования и копии "R100\0old\0new\0"
function parseNameStatus(out: string): NameStatus[] {
  const parts = out.split("\0");
  const res: NameStatus[] = [];
  let i = 0;
  while (i < parts.length && parts[i] !== "") {
    const code = parts[i++]!;
    if (code[0] === "R" || code[0] === "C") {
      const old = parts[i++]!;
      const path = parts[i++]!;
      res.push({ path, old_path: old, status: statusOf(code) });
    } else {
      res.push({ path: parts[i++]!, status: statusOf(code) });
    }
  }
  return res;
}

type Counts = { added: number | null; removed: number | null };

// --numstat -z: "add\trem\tpath\0", у переименования "add\trem\t\0old\0new\0"; у двоичных "-"
function parseNumstat(out: string): Map<string, Counts> {
  const parts = out.split("\0");
  const res = new Map<string, Counts>();
  let i = 0;
  while (i < parts.length && parts[i] !== "") {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[i++]!);
    if (!m) continue;
    let path = m[3]!;
    if (path === "") {
      i++; // старое имя
      path = parts[i++]!;
    }
    res.set(path, {
      added: m[1] === "-" ? null : Number(m[1]),
      removed: m[2] === "-" ? null : Number(m[2]),
    });
  }
  return res;
}

/**
 * Файлы диффа и число изменённых строк (добавлено + удалено; у двоичных 0): `git diff --numstat <args>`.
 * Для сравнения диффов (экзамен моделей). Ошибка git — исключение.
 */
export async function diffFileLines(cwd: string, args: string[]): Promise<Map<string, number>> {
  const r = await gitOk(cwd, ["diff", ...FLAGS, "--numstat", "-z", ...args]);
  const out = new Map<string, number>();
  for (const [path, c] of parseNumstat(r.stdout)) out.set(path, (c.added ?? 0) + (c.removed ?? 0));
  return out;
}

async function runDiff(
  cwd: string,
  range: string[],
): Promise<{ files: DiffFile[]; patch: string; truncated: boolean }> {
  const [ns, num, pt] = await Promise.all([
    gitOk(cwd, ["diff", ...FLAGS, "--name-status", "-z", ...range]),
    gitOk(cwd, ["diff", ...FLAGS, "--numstat", "-z", ...range]),
    gitOk(cwd, ["diff", ...FLAGS, ...range]),
  ]);
  const counts = parseNumstat(num.stdout);
  const files = parseNameStatus(ns.stdout).map((f): DiffFile => {
    const c = counts.get(f.path);
    return { ...f, added: c ? c.added : null, removed: c ? c.removed : null };
  });
  let patch = pt.stdout;
  let truncated = false;
  if (Buffer.byteLength(patch) > PATCH_LIMIT) {
    patch = Buffer.from(patch).subarray(0, PATCH_LIMIT).toString().replace(/�$/, "");
    truncated = true;
  }
  return { files, patch, truncated };
}

export async function taskDiff(opts: {
  repo: string;
  mainBranch: string;
  id: string;
  merged?: string;
}): Promise<TaskDiff> {
  const { repo, mainBranch, id } = opts;
  const branch = "task/" + id;

  const wt = taskWorktree(repo, id);
  if (fs.existsSync(wt)) {
    const mb = await git(wt, ["merge-base", mainBranch, "HEAD"]);
    if (mb.code === 0) {
      const d = await runDiff(wt, [mb.stdout.trim()]);
      return { id, source: "worktree", base: mainBranch, head: branch, ...d };
    }
  }

  if (await branchExists(repo, branch)) {
    const d = await runDiff(repo, [mainBranch + "..." + branch]);
    return { id, source: "branch", base: mainBranch, head: branch, ...d };
  }

  // merged — коммит слияния (--no-ff): его первый родитель — main до слияния.
  // Если ветка уже была в main (kind: "already"), merged — просто HEAD, и дифф может показать чужой коммит.
  const merged = opts.merged?.trim();
  if (merged && /^[0-9a-f]{4,40}$/i.test(merged)) {
    const c = await git(repo, ["rev-parse", "--verify", "--quiet", merged + "^{commit}"]);
    const p = await git(repo, ["rev-parse", "--verify", "--quiet", merged + "^1"]);
    if (c.code === 0 && p.code === 0) {
      const d = await runDiff(repo, [merged + "^1", merged]);
      return { id, source: "merged", base: p.stdout.trim().slice(0, 7), head: merged, ...d };
    }
  }

  return { id, source: "none", base: mainBranch, head: branch, files: [], patch: "", truncated: false };
}
