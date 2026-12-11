import type { DatabaseSync } from "node:sqlite";
import type { Project, Task } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import { getTask, listTasks } from "../db/tasks.ts";
import { git } from "../git/exec.ts";

// После слияния в main: файл, выросший сверх базы длин (app/scripts/line-baseline.json), получает задачу «разбить файл».
// Правила длины те же, что в scripts/check-rules.ts: расширения .ts/.sh, лимит 500, db/migrations.ts исключён.

const LIMIT = 500;
const BASELINE_REL = "app/scripts/line-baseline.json";
const EXTENSIONS = [".ts", ".sh"];
const EXCLUDED = new Set(["app/server/src/db/migrations.ts"]);

export type ReadFile = (rel: string) => Promise<string | null>;

export function countLines(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

export function parseBaseline(text: string | null): Record<string, number> {
  if (text === null) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    const out: Record<string, number> = {};
    if (parsed && typeof parsed === "object") {
      for (const [k, v] of Object.entries(parsed)) if (typeof v === "number") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** Выросшие сверх базы файлы среди изменённых (пути от корня репозитория, база — от app/). */
export async function grownFiles(changed: string[], read: ReadFile): Promise<string[]> {
  const candidates = [...new Set(changed)].filter(
    (f) => f.startsWith("app/") && EXTENSIONS.some((e) => f.endsWith(e)) && !EXCLUDED.has(f),
  );
  if (candidates.length === 0) return [];
  const baseline = parseBaseline(await read(BASELINE_REL));
  const grown: string[] = [];
  for (const rel of candidates) {
    const text = await read(rel);
    if (text === null) continue;
    if (countLines(text) > (baseline[rel.slice("app/".length)] ?? LIMIT)) grown.push(rel);
  }
  return grown;
}

function areaOf(rel: string): string {
  if (rel.startsWith("app/web/")) return "WEB";
  if (rel.startsWith("app/shared/")) return "SHARED";
  if (rel.startsWith("app/server/")) return "SERVER";
  return "TOOLS";
}

function testOf(rel: string): string | null {
  const m = /^app\/(server|shared)\/src\/(.+)\.ts$/.exec(rel);
  if (!m) return null;
  return `app/${m[1]}/test/${m[2]!.split("/").pop()}.test.ts`;
}

export const splitTitle = (rel: string) => `Разбить файл ${rel}: вырос сверх базы длин`;

/** Создаёт по одной задаче на выросший файл; открытую такую же не дублирует. Возвращает ID созданных. */
export function createSplitTasks(db: DatabaseSync, board: Board, project: Project, from: Task, grown: string[]): string[] {
  const created: string[] = [];
  const open = listTasks(db, project.id).filter((t) => t.status !== "done" && t.status !== "old");
  for (const rel of grown) {
    const title = splitTitle(rel);
    if (open.some((t) => t.title === title)) continue;
    const slug = rel.replace(/^app\//, "").replace(/\.[a-z]+$/, "").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    const base = `SPR-${from.sprint}-${areaOf(rel)}-SPLIT_${slug}`;
    let id = base;
    for (let n = 2; getTask(db, project.id, id); n++) id = `${base}_${n}`;
    const test = testOf(rel);
    const t = board.create(project.id, {
      id,
      title,
      priority: "P3",
      scope: test ? [rel, test] : [rel],
      body: `## Цель\nФайл ${rel} вырос сверх базы длин (app/scripts/line-baseline.json) после слияния ${from.id}. Разбей его на части без изменения поведения, обнови базу длин командой \`node scripts/check-rules.ts --write-baseline\` в app/.\n`,
    });
    open.push(t);
    created.push(id);
  }
  return created;
}

/** Чтение файла из основной ветки проекта; нет файла — null. */
export function mainReader(project: Project): ReadFile {
  return async (rel) => {
    const r = await git(project.path, ["show", `refs/heads/${project.main_branch}:${rel}`]);
    return r.code === 0 ? r.stdout : null;
  };
}

/** Хук после слияния: сбой не ломает слияние, а пишется заметкой в журнал влитой задачи. */
export async function splitGrownFiles(
  db: DatabaseSync, board: Board, project: Project, task: Task, changed: string[], read: ReadFile = mainReader(project),
): Promise<string[]> {
  try {
    const ids = createSplitTasks(db, board, project, task, await grownFiles(changed, read));
    if (ids.length > 0) board.note(project.id, task.id, "sheber", `файлы выросли сверх базы длин — заведены задачи на разбиение: ${ids.join(", ")}`);
    return ids;
  } catch (e) {
    try {
      board.note(project.id, task.id, "sheber", `задачи на разбиение выросших файлов не заведены: ${e instanceof Error ? e.message : String(e)}`);
    } catch { /* журнал недоступен — слияние важнее */ }
    return [];
  }
}
