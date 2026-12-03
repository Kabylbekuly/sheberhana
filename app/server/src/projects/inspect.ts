import fs from "node:fs";
import path from "node:path";
import type { KitBoard, ListSuggestion, ProjectInspection, StringSuggestion } from "@sheberhana/shared";
import { WORKFLOW_PATH, draftWorkflow } from "../core/workflow.ts";
import { git } from "../git/exec.ts";
import { detectStack } from "./stack.ts";
import { readKitBoard } from "./kit.ts";

// Осмотр папки до подключения. git — только чтение; путь идёт аргументом execFile, не в строку оболочки.
// Файлы сами не читаем: только то, что читают detectStack и readKitBoard.

export type InspectDeps = {
  findByPath: (root: string) => { id: number; name: string; archived?: boolean } | undefined;
};

const MAX_DIRTY = 20;
const KIT_FOLDERS = ["new", "work", "review", "hold", "done", "old"] as const;

function emptySuggest(): ProjectInspection["suggest"] {
  const s = (): StringSuggestion => ({ value: "", why: "" });
  const l = (): ListSuggestion => ({ value: [], why: "" });
  return { name: s(), main_branch: s(), check: s(), setup: s(), commands: l(), conflict_zones: l() };
}

async function hasRef(root: string, ref: string): Promise<boolean> {
  return (await git(root, ["show-ref", "--verify", "--quiet", ref])).code === 0;
}

async function currentBranch(root: string): Promise<string | null> {
  const r = await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const b = r.stdout.trim();
  return r.code === 0 && b !== "" ? b : null;
}

async function mainBranch(root: string, current: string | null): Promise<StringSuggestion> {
  const r = await git(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  const remote = r.stdout.trim();
  if (r.code === 0 && remote !== "") {
    return { value: remote.startsWith("origin/") ? remote.slice("origin/".length) : remote, why: "origin/HEAD" };
  }
  for (const b of ["main", "master"]) {
    if (await hasRef(root, `refs/heads/${b}`)) return { value: b, why: `есть ветка ${b}` };
  }
  if (current) return { value: current, why: "других веток нет — текущая" };
  return { value: "", why: "" };
}

/** Пути из `git status --porcelain -z`; у переименований второй путь (откуда) пропускается. */
async function dirtyPaths(root: string): Promise<string[]> {
  const r = await git(root, ["status", "--porcelain", "-z"]);
  if (r.code !== 0) return [];
  const parts = r.stdout.split("\0");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]!;
    if (e.length < 4) continue;
    out.push(e.slice(3));
    if (e[0] === "R" || e[0] === "C") i++;
  }
  return out;
}

function kitSuggest(kit: KitBoard | null, stack: ReturnType<typeof detectStack>) {
  const check: StringSuggestion =
    kit?.check ? { value: kit.check, why: "sheberhana/PROJECT.md" } : stack.check;
  const setup: StringSuggestion = kit?.setup ? { value: kit.setup, why: "sheberhana/setup.sh" } : stack.setup;
  const commands: ListSuggestion =
    kit && kit.commands.length > 0 ? { value: kit.commands, why: "sheberhana/commands.txt" } : stack.commands;
  return { check, setup, commands };
}

export async function inspectRepo(p: string, deps: InspectDeps): Promise<ProjectInspection> {
  const res: ProjectInspection = {
    path: p,
    exists: false,
    is_dir: false,
    is_git: false,
    root: null,
    is_root: false,
    current_branch: null,
    dirty: [],
    dirty_count: 0,
    connected: null,
    stacks: [],
    kit: null,
    suggest: emptySuggest(),
    warnings: [],
  };

  res.exists = fs.existsSync(p);
  if (!res.exists) {
    res.warnings.push(`Папки ${p} нет`);
    return res;
  }
  try {
    res.is_dir = fs.statSync(p).isDirectory();
  } catch {
    res.is_dir = false;
  }
  if (!res.is_dir) {
    res.warnings.push(`${p} — не папка`);
    return res;
  }
  let real: string;
  try {
    real = fs.realpathSync(p);
  } catch {
    res.warnings.push(`Папки ${p} нет`);
    return res;
  }

  // Корень, от которого идёт остальной осмотр: корень репозитория или сама папка, если git нет.
  let base = real;
  const top = await git(real, ["rev-parse", "--show-toplevel"]);
  const topPath = top.stdout.trim();
  if (top.code === 0 && topPath !== "") {
    let root: string;
    try {
      root = fs.realpathSync(topPath);
    } catch {
      root = topPath;
    }
    res.is_git = true;
    res.root = root;
    res.is_root = root === real;
    base = root;
    if (!res.is_root) res.warnings.push(`Это подпапка репозитория. Корень — ${root}, подключать нужно его`);
  } else {
    res.warnings.push(`${p} — не git-репозиторий (нет .git). Создайте репозиторий: git init`);
  }

  if (res.is_git) {
    res.current_branch = await currentBranch(base);
    if (res.current_branch === null) res.warnings.push("HEAD не на ветке (detached) — текущая ветка не определена");
    res.suggest.main_branch = await mainBranch(base, res.current_branch);
    const main = res.suggest.main_branch.value;
    if (res.current_branch !== null && main !== "" && res.current_branch !== main) {
      res.warnings.push(`Текущая ветка ${res.current_branch}, а основная — ${main}`);
    }

    const dirty = await dirtyPaths(base);
    res.dirty_count = dirty.length;
    res.dirty = dirty.slice(0, MAX_DIRTY);
    if (dirty.length > 0) {
      res.warnings.push(
        `Есть незакоммиченные изменения (${dirty.length}): задачи начнутся от последнего коммита, без них`,
      );
    }
  }

  const found = deps.findByPath(base);
  if (found) {
    const archived = found.archived === true;
    res.connected = { id: found.id, name: found.name, archived };
    res.warnings.push(
      archived
        ? `Папка уже подключена как проект «${found.name}», но он отключён — верните его в списке проектов`
        : `Папка уже подключена как проект «${found.name}»`,
    );
  }

  const stack = detectStack(base);
  const kit = readKitBoard(base);
  res.stacks = stack.stacks;
  res.kit = kit;
  const fromKit = kitSuggest(kit, stack);
  res.suggest.name = { value: path.basename(base), why: "имя папки" };
  res.suggest.check = fromKit.check;
  res.suggest.setup = fromKit.setup;
  res.suggest.commands = fromKit.commands;
  res.suggest.conflict_zones = stack.conflict_zones;

  if (kit) {
    const counts = KIT_FOLDERS.map((f) => `${f} ${kit.counts[f]}`).join(", ");
    res.warnings.push(`Найдена доска kit: ${counts} — задачи можно перенести при подключении`);
    for (const n of kit.notes) res.warnings.push(`kit: ${n}`);
  }
  res.warnings.push(...stack.notes);
  // черновик правил процесса: только если файла в папке ещё нет (имена файлов, содержимое не читается)
  if (!fs.existsSync(path.join(base, WORKFLOW_PATH))) {
    res.workflow_draft = draftWorkflow(base, { check: res.suggest.check.value });
  }
  return res;
}
