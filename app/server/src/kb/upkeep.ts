import { readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { KB_BODY_MAX } from "@sheberhana/shared";
import type { KbUpkeepMode } from "@sheberhana/shared";
import { getKbUpkeepMode, getPage, insertProposal, listPages, updatePageRow } from "../db/kb.ts";
import { withTx } from "../db/tx.ts";
import { nowSecond } from "../core/time.ts";
import { git } from "../git/exec.ts";
import { taskFilePath } from "../git/worktree.ts";
import { updatePage } from "./pages.ts";
import type { KbAuthor } from "./pages.ts";
import { parseProposalFile } from "./proposals.ts";

// Живая база: исполнитель кладёт новые версии страниц своего раздела в `<папка задачи>/kb-out/<ID>/<id-страницы>.md`,
// после влития сервис применяет их (сразу или предложением — настройка проекта kb_upkeep). Страница, чьи пути-источники
// задача поменяла без правки, помечается «устарела» (kb_pages.stale_by = ID задачи).

/** Имя папки с правками базы из задачи рядом с файлами задач. */
export const KB_OUT_DIR = "kb-out";
const MAX_FILE = 1024 * 1024;

/** Папка kb-out задачи: `<папка файлов задач>/kb-out/<ID>`. */
export function kbOutDir(repo: string, taskId: string): string {
  return path.join(path.dirname(taskFilePath(repo, taskId)), KB_OUT_DIR, taskId);
}

/** Путь репозитория без `./` в начале и `/` в конце; пустой и `.` — весь репозиторий. */
function normPath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
}

/** Пути пересекаются: совпадают или один — папка другого. Пустой путь (корень) пересекается со всем. */
export function pathsOverlap(a: string, b: string): boolean {
  const x = normPath(a);
  const y = normPath(b);
  if (x === "" || x === "." || y === "" || y === ".") return true;
  return x === y || y.startsWith(`${x}/`) || x.startsWith(`${y}/`);
}

/** Хотя бы один путь из `paths` пересекается с путями-источниками страницы. */
export function touchesSources(sources: readonly string[] | undefined, paths: readonly string[]): boolean {
  if (!sources || sources.length === 0) return false;
  return sources.some((s) => paths.some((p) => pathsOverlap(s, p)));
}

/** Файлы, изменённые веткой задачи относительно основной ветки (с точки расхождения); нет ветки — пусто. */
export async function branchChangedFiles(repo: string, mainBranch: string, branch: string): Promise<string[]> {
  const r = await git(repo, ["diff", "--name-only", "-z", `${mainBranch}...${branch}`, "--"]);
  if (r.code !== 0) return [];
  return r.stdout.split("\0").filter((f) => f !== "");
}

export interface UpkeepResult {
  /** Страницы, получившие новую версию. */
  applied: number[];
  /** Страницы, по которым заведено предложение владельцу. */
  proposed: number[];
  /** Страницы, помеченные «устарела». */
  stale: number[];
  /** Ошибки разбора файлов: `kb-out/<имя>: текст`. */
  errors: string[];
}

interface OutFile {
  name: string;
  page: number;
  title: string | null;
  version: number | null;
  body: string;
}

/** Номер страницы из имени файла: `12.md` или `page-12.md`. */
function pageFromName(name: string): number | null {
  const m = /^(?:page-)?(\d+)\.md$/.exec(name);
  return m ? Number(m[1]) : null;
}

/** Читает `*.md` папки kb-out; файл без шапки — целиком новое тело страницы из имени файла. */
async function readOutFiles(dir: string, errors: string[]): Promise<OutFile[]> {
  let names: string[];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    names = entries.filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => e.name).sort();
  } catch {
    return [];
  }
  const out: OutFile[] = [];
  for (const name of names) {
    const fail = (text: string) => errors.push(`${KB_OUT_DIR}/${name}: ${text}`);
    let text: string;
    try {
      const file = path.join(dir, name);
      if ((await stat(file)).size > MAX_FILE) {
        fail("файл больше 1 МБ");
        continue;
      }
      text = await readFile(file, "utf8");
    } catch (e) {
      fail(`не удалось прочитать файл: ${(e as Error).message}`);
      continue;
    }
    const byName = pageFromName(name);
    if (!text.replace(/^﻿/, "").startsWith("---")) {
      if (byName === null) fail("имя файла — не номер страницы (нужно <id-страницы>.md)");
      else if (text.length > KB_BODY_MAX) fail(`текст длиннее ${KB_BODY_MAX} знаков`);
      else out.push({ name, page: byName, title: null, version: null, body: text });
      continue;
    }
    const parsed = parseProposalFile(text);
    if ("error" in parsed) {
      fail(parsed.error);
      continue;
    }
    const page = parsed.page ?? byName;
    if (page === null) {
      fail("новые страницы из задачи не заводятся — укажи page: <id> существующей страницы");
      continue;
    }
    out.push({ name, page, title: parsed.title, version: parsed.version, body: parsed.body });
  }
  return out;
}

export interface UpkeepInput {
  projectId: number;
  taskId: string;
  /** Папка kb-out задачи; после разбора удаляется. */
  dir: string;
  /** Файлы, изменённые задачей (пути репозитория). */
  changed: readonly string[];
  /** Автор новых версий — исполнитель задачи. */
  author: string;
  /** Режим; без него — настройка проекта. */
  mode?: KbUpkeepMode;
}

/**
 * После влития задачи: применяет правки из kb-out и помечает «устарела» страницы, чьи источники задача поменяла
 * без правки. Сразу (apply) — новая версия с заметкой «по [[ID]]»; если страница изменилась после того, как
 * исполнитель её прочитал (версия в шапке не совпала), или режим propose — предложение владельцу.
 */
export async function applyTaskKbOut(db: DatabaseSync, input: UpkeepInput): Promise<UpkeepResult> {
  const res: UpkeepResult = { applied: [], proposed: [], stale: [], errors: [] };
  const files = await readOutFiles(input.dir, res.errors);
  const mode = input.mode ?? getKbUpkeepMode(db, input.projectId);
  const author: KbAuthor = { name: input.author.trim() || "agent", kind: "agent" };
  const note = `по [[${input.taskId}]]`;
  /** Страницы, по которым исполнитель положил правку (даже без изменений) — их не помечаем «устарела». */
  const handled = new Set<number>();

  for (const f of files) {
    const fail = (text: string) => res.errors.push(`${KB_OUT_DIR}/${f.name}: ${text}`);
    const page = getPage(db, f.page);
    if (!page || page.project_id !== input.projectId) {
      fail(`страница ${f.page} не найдена в проекте`);
      continue;
    }
    if (page.deleted !== null) {
      fail(`страница ${f.page} в корзине`);
      continue;
    }
    if (handled.has(page.id)) {
      fail(`страница ${f.page} уже взята из другого файла`);
      continue;
    }
    handled.add(page.id);
    const title = f.title ?? page.title;
    try {
      if (f.body === page.body && title === page.title) {
        // правка совпала с текущей версией: исполнитель подтвердил, что страница верна
        if (page.stale_by) updatePageRow(db, page.id, { stale_by: null });
        continue;
      }
      const baseVersion = f.version ?? page.version;
      if (mode === "apply" && baseVersion === page.version) {
        updatePage(db, input.projectId, page.id, { title, body: f.body, note }, author);
        res.applied.push(page.id);
        continue;
      }
      insertProposal(db, {
        project_id: input.projectId,
        plan_id: null,
        task_id: input.taskId,
        page_id: page.id,
        file: `${KB_OUT_DIR}/${f.name}`,
        title,
        kind: page.kind,
        parent_id: page.parent_id,
        body: f.body,
        base_version: baseVersion,
        created: nowSecond(),
      });
      res.proposed.push(page.id);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
  }

  withTx(db, () => {
    if (input.changed.length > 0) {
      for (const page of listPages(db, input.projectId, { deleted: false })) {
        if (handled.has(page.id) || !touchesSources(page.sources, input.changed)) continue;
        updatePageRow(db, page.id, { stale_by: input.taskId });
        res.stale.push(page.id);
      }
    }
  });

  await rm(input.dir, { recursive: true, force: true });
  return res;
}

/** Строка в журнал задачи об итогах; пусто — ничего не произошло. */
export function upkeepNote(r: UpkeepResult, name: (id: number) => string): string {
  const list = (ids: number[]) => ids.map((id) => `«${name(id)}»`).join(", ");
  const parts: string[] = [];
  if (r.applied.length) parts.push(`обновлены: ${list(r.applied)}`);
  if (r.proposed.length) parts.push(`предложены владельцу: ${list(r.proposed)}`);
  if (r.stale.length) parts.push(`устарели (источники изменены без правки): ${list(r.stale)}`);
  if (r.errors.length) parts.push(`не применено: ${r.errors.join("; ")}`);
  return parts.length ? `база знаний после влития — ${parts.join("; ")}` : "";
}
