import type { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { TaskIdSchema, TaskSchema } from "@sheberhana/shared";
import type { KitBoard, KitCounts, KitImportResult, Task, TaskStatus } from "@sheberhana/shared";
import { parseTaskFile, taskFieldsFromFile } from "../core/taskfile.ts";
import { addEvent, getTask, insertTask } from "../db/tasks.ts";
import { withTx } from "../db/tx.ts";
import { nowMinute } from "../core/time.ts";

// Доска kit (папка sheberhana/ в корне репозитория) только читается: ничего не пишется, не переносится, не удаляется.

const FOLDERS = ["new", "work", "review", "hold", "done", "old"] as const;
type Folder = (typeof FOLDERS)[number];
const IMPORT_ORDER: Folder[] = ["work", "review", "new", "hold", "done", "old"];
const MAX_FILE = 1024 * 1024;

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function mdFiles(dir: string): string[] {
  if (!isDir(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name)
    .sort();
}

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function readText(p: string): string | null {
  try {
    if (!statSync(p).isFile()) return null;
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

/** Команда check из PROJECT.md; null — не нашли однозначно, причина — в notes. */
export function checkFromProjectMd(text: string, notes: string[]): string | null {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => /^##\s+Области и проверки\s*$/.test(l));
  const values: string[] = [];
  let seeBelow = false;
  if (start >= 0) {
    let col = -1;
    for (let i = start + 1; i < lines.length; i++) {
      const l = lines[i]!;
      if (/^#{1,2}\s/.test(l)) break;
      if (!l.trim().startsWith("|")) continue;
      const cells = splitRow(l);
      if (col < 0) {
        col = cells.findIndex((c) => c.replace(/`/g, "").trim().toLowerCase() === "check");
        if (col < 0) break;
        continue;
      }
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue; // разделитель |---|
      const cell = (cells[col] ?? "").trim();
      let v: string;
      const code = /^`([^`]+)`$/.exec(cell);
      if (code) v = code[1]!.trim();
      // Пояснение вперемешку с командой («делает только владелец: сразу `sheber hold`») — не check.
      else if (cell.includes("`")) continue;
      else v = cell;
      if (v.startsWith("см.")) {
        seeBelow = true;
        continue;
      }
      if (v === "" || v === "нет" || v === "—" || v === "-" || /<[^>]*>/.test(v)) continue;
      values.push(v);
    }
  }
  const uniq = [...new Set(values)];
  if (uniq.length === 1) return uniq[0]!;
  if (uniq.length > 1) {
    notes.push(`в PROJECT.md разные check по областям: ${uniq.join("; ")}`);
    return null;
  }
  if (seeBelow) {
    const blocks: string[][] = [];
    let cur: string[] | null = null;
    for (const l of lines) {
      if (/^\s*```/.test(l)) {
        if (cur) {
          blocks.push(cur);
          cur = null;
        } else cur = [];
      } else if (cur) cur.push(l);
    }
    if (blocks.length === 1) {
      const body = blocks[0]!.map((l) => l.trim()).filter((l) => l !== "");
      if (body.length === 1) return body[0]!;
    }
  }
  notes.push("check в PROJECT.md не найден");
  return null;
}

export function readKitBoard(root: string): KitBoard | null {
  const kit = join(root, "sheberhana");
  if (!isDir(kit)) return null;
  if (!["new", "work", "hold", "done"].some((f) => isDir(join(kit, f)))) return null;

  const notes: string[] = [];
  const counts = {} as KitCounts;
  for (const f of FOLDERS) counts[f] = mdFiles(join(kit, f)).length;

  const commandsText = readText(join(kit, "commands.txt"));
  const commands =
    commandsText === null
      ? []
      : commandsText
          .replace(/\r\n/g, "\n")
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l !== "" && !l.startsWith("#"));
  if (commandsText === null) notes.push("commands.txt нет — команды не заданы");

  const setupPath = join(kit, "setup.sh");
  const setup = existsSync(setupPath) ? `bash ${shq(setupPath)} ${shq(root)}` : null;

  const projectMd = readText(join(kit, "PROJECT.md"));
  let check: string | null = null;
  if (projectMd === null) notes.push("PROJECT.md нет — check не найден");
  else check = checkFromProjectMd(projectMd, notes);

  return { counts, commands, check, setup, notes };
}

function skip(res: KitImportResult, file: string, reason: string): void {
  res.skipped.push({ file, reason });
}

export function importKitTasks(
  db: DatabaseSync,
  projectId: number,
  root: string,
  opts?: { now?: string },
): KitImportResult {
  const now = opts?.now ?? nowMinute();
  const res: KitImportResult = { imported: [], skipped: [] };
  const seen = new Set<string>();
  const kit = join(root, "sheberhana");

  for (const folder of IMPORT_ORDER) {
    for (const name of mdFiles(join(kit, folder))) {
      const rel = `sheberhana/${folder}/${name}`;
      const path = join(kit, folder, name);
      try {
        if (statSync(path).size > MAX_FILE) {
          skip(res, rel, "файл больше 1 МБ");
          continue;
        }
        const parsed = parseTaskFile(readFileSync(path, "utf8"));
        const f = taskFieldsFromFile(parsed.fields);
        const id = f.id ?? name.slice(0, -3);
        if (!TaskIdSchema.safeParse(id).success) {
          skip(res, rel, "не похоже на задачу kit");
          continue;
        }
        if (seen.has(id) || getTask(db, projectId, id)) {
          skip(res, rel, "уже есть в проекте");
          continue;
        }
        let status: TaskStatus;
        const moved = folder === "work" || folder === "review";
        if (folder === "new") status = parsed.fields.status === "draft" ? "draft" : "new";
        else if (moved) status = "new";
        else status = folder;

        const m = /^SPR-(\d+)-([A-Z]+)-/.exec(id)!;
        const raw: Task = {
          ...f,
          id,
          project_id: projectId,
          title: f.title ?? id,
          sprint: f.sprint ?? Number(m[1]),
          area: f.area ?? m[2]!,
          priority: f.priority ?? "P2",
          status,
          branch: f.branch ?? `task/${id}`,
          scope: f.scope ?? [],
          depends_on: f.depends_on ?? [],
          check: f.check ?? "",
          cost: f.cost ?? 0,
          tokens: f.tokens ?? 0,
          returns: f.returns ?? 0,
          created: f.created ?? now,
          updated: f.updated ?? now,
        };
        const owner = raw.owner;
        if (moved) {
          delete raw.owner;
          delete raw.reviewer;
        }
        const parsedTask = TaskSchema.safeParse(raw);
        if (!parsedTask.success) {
          const why = parsedTask.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
          skip(res, rel, `ошибка в шапке: ${why}`);
          continue;
        }
        const task = parsedTask.data;

        withTx(db, () => {
          insertTask(db, task, parsed.body);
          for (const e of parsed.events) addEvent(db, projectId, id, e.time, e.who, e.text);
          if (moved) {
            const who = owner ? ` (исполнитель ${owner})` : "";
            addEvent(db, projectId, id, now, "kit-import", `импорт из kit: была в ${folder}${who}, перенесена в new`);
          }
          addEvent(db, projectId, id, now, "kit-import", `импорт из kit: ${rel}`);
        });
        seen.add(id);
        res.imported.push({ id, status, from: folder });
      } catch (err) {
        skip(res, rel, err instanceof Error ? err.message : String(err));
      }
    }
  }
  return res;
}
