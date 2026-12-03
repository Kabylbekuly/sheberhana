import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { CreateTaskSchema, PrioritySchema, TaskIdSchema } from "@sheberhana/shared";
import type { CreateTask, PlanFileError } from "@sheberhana/shared";
import { parseEstimate, parseTaskFile, taskFieldsFromFile } from "../core/taskfile.ts";

// Разбор папки плана, которую заполняет lead. Модуль только читает указанную папку.

/** Служебные файлы папки плана — не задачи. */
export const RESERVED_FILES = ["SUMMARY.md", "QUESTIONS.md", "BOARD.md", "TEMPLATE.md"];

const MAX_FILE = 1024 * 1024;

function hasHeader(text: string): boolean {
  const lines = text.replace(/^﻿/, "").replace(/\r\n/g, "\n").split("\n");
  return lines[0] === "---" && lines.indexOf("---", 1) > 0;
}

export function parsePlanTask(file: string, text: string): { data: CreateTask } | { error: string } {
  const clean = text.replace(/^﻿/, "");
  if (!hasHeader(clean)) return { error: "нет шапки задачи (строки --- в начале и конце полей)" };
  const parsed = parseTaskFile(clean);
  const f = taskFieldsFromFile(parsed.fields);

  const id = (f.id ?? file.replace(/\.md$/, "")).trim();
  if (!TaskIdSchema.safeParse(id).success) {
    return { error: `неверный ID «${id}»: нужен вид SPR-<спринт>-<ОБЛАСТЬ>-<ИМЯ>` };
  }
  const title = (f.title ?? "").trim();
  if (title === "") return { error: `${id}: пустое поле title` };

  let priority: CreateTask["priority"] = "P2";
  const rawPriority = (parsed.fields.priority ?? "").trim();
  if (rawPriority !== "") {
    const p = PrioritySchema.safeParse(rawPriority);
    if (!p.success) return { error: `${id}: неверный priority «${rawPriority}» — нужен P0, P1, P2 или P3` };
    priority = p.data;
  }
  if (parsed.body === "") return { error: `${id}: нет раздела «## Цель» — описание задачи не найдено` };
  // родитель подзадачи: `parent:` (как пишет lead) или `parent_id:` (как в файле задачи доски)
  const rawParent = (parsed.fields.parent ?? parsed.fields.parent_id ?? "").trim();
  if (rawParent !== "" && !TaskIdSchema.safeParse(rawParent).success) {
    return { error: `${id}: неверный parent «${rawParent}» — нужен ID задачи вида SPR-<спринт>-<ОБЛАСТЬ>-<ИМЯ>` };
  }
  if (rawParent === id) return { error: `${id}: parent указывает на саму задачу` };

  const estimate = parseEstimate(parsed.fields.estimate);
  if (typeof estimate === "object") return { error: `${id}: ${estimate.error}` };

  const data: CreateTask = {
    id,
    title,
    priority,
    draft: true,
    scope: f.scope ?? [],
    depends_on: f.depends_on ?? [],
    body: parsed.body,
  };
  if (f.check !== undefined) data.check = f.check;
  if (f.engine !== undefined) data.engine = f.engine;
  if (f.model !== undefined) data.model = f.model;
  if (f.complexity !== undefined) data.complexity = f.complexity;
  if (estimate !== undefined) data.estimate_min = estimate;
  if (f.max_turns !== undefined) data.max_turns = f.max_turns;
  if (rawParent !== "") data.parent_id = rawParent;

  const checked = CreateTaskSchema.safeParse(data);
  if (!checked.success) return { error: `${id}: задача не проходит проверку полей` };
  return { data: checked.data };
}

export interface PlanDir {
  tasks: { file: string; data: CreateTask }[];
  errors: PlanFileError[];
  summary: string;
  questions: string;
}

async function readOptional(path: string): Promise<string> {
  try {
    const s = await stat(path);
    if (!s.isFile() || s.size > MAX_FILE) return "";
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

export async function readPlanDir(dir: string): Promise<PlanDir> {
  const out: PlanDir = { tasks: [], errors: [], summary: "", questions: "" };
  let names: string[];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    names = entries
      .filter((e) => e.isFile() && e.name.endsWith(".md"))
      .map((e) => e.name)
      .sort();
  } catch {
    return out;
  }

  out.summary = await readOptional(join(dir, "SUMMARY.md"));
  out.questions = await readOptional(join(dir, "QUESTIONS.md"));

  const seen = new Map<string, string>();
  for (const name of names) {
    if (RESERVED_FILES.includes(name)) continue;
    const path = join(dir, name);
    let text: string;
    try {
      if ((await stat(path)).size > MAX_FILE) {
        out.errors.push({ file: name, text: "файл больше 1 МБ" });
        continue;
      }
      text = await readFile(path, "utf8");
    } catch (e) {
      out.errors.push({ file: name, text: `не удалось прочитать файл: ${(e as Error).message}` });
      continue;
    }
    const res = parsePlanTask(name, text);
    if ("error" in res) {
      out.errors.push({ file: name, text: res.error });
      continue;
    }
    const prev = seen.get(res.data.id);
    if (prev !== undefined) {
      out.errors.push({ file: name, text: `ID ${res.data.id} уже занят файлом ${prev}` });
      continue;
    }
    seen.set(res.data.id, name);
    out.tasks.push({ file: name, data: res.data });
  }
  return out;
}
