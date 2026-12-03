import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { PassportDraftBodySchema, PassportDraftSchema, PassportSchema, projectReadiness } from "@sheberhana/shared";
import type { Passport, PassportDraft, PassportDraftBody, PassportField, Project, UpdateProject } from "@sheberhana/shared";
import { parseWorkflow, readWorkflowSource, WORKFLOW_PATH } from "../core/workflow.ts";
import { nowMinute } from "../core/time.ts";
import { git } from "../git/exec.ts";
import { agentCount, kbPagesByProject } from "../overview/projects.ts";
import { detectStack } from "./stack.ts";

// Паспорт проекта: сводка одним ответом, давность и черновик от модели (хранится до решения владельца).

const MATERIAL_FILE_MAX = 6000;
const DOCS_MAX = 60;
const MERGES_MAX = 30;

// ---------- сводка ----------

/** Правила процесса главной ветки: нет файла — exists=false; сбой чтения — в errors. */
export async function readPassportWorkflow(project: Pick<Project, "path" | "main_branch">): Promise<Passport["workflow"]> {
  const out: Passport["workflow"] = { exists: false, branch: project.main_branch, done: [], protected: [], errors: [] };
  if (!fs.existsSync(project.path)) return out;
  let src: string | null;
  try {
    src = await readWorkflowSource(project.path, project.main_branch);
  } catch (e) {
    out.errors.push(`файл не прочитан: ${e instanceof Error ? e.message : String(e)}`);
    return out;
  }
  if (src === null) return out;
  const parsed = parseWorkflow(src);
  out.errors = parsed.errors;
  if (parsed.fatal) return out; // не разобран: правила не действуют, поэтому exists=false и пустые списки
  out.exists = true;
  out.done = parsed.workflow.done;
  out.protected = parsed.workflow.protected;
  return out;
}

/** Когда меняли паспорт и сколько задач влито с тех пор. */
export function passportFreshness(db: DatabaseSync, projectId: number): Passport["freshness"] {
  const row = db.prepare("SELECT passport_updated FROM projects WHERE id = ?").get(projectId) as { passport_updated: string | null } | undefined;
  const updated = row?.passport_updated ?? null;
  const merged = db
    .prepare("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND merged IS NOT NULL AND merged <> '' AND (? IS NULL OR merged > ?)")
    .get(projectId, updated, updated) as { n: number };
  return { updated, merged_since: Number(merged.n) };
}

export async function buildPassport(db: DatabaseSync, project: Project): Promise<Passport> {
  const kbPages = kbPagesByProject(db).get(project.id) ?? 0;
  return PassportSchema.parse({
    project_id: project.id,
    name: project.name,
    description: project.description ?? "",
    stack: project.stack ?? [],
    goal: project.goal ?? "",
    rules: project.rules ?? "",
    links: project.links ?? [],
    commands: { check: project.check, check_fast: project.check_fast ?? "", setup: project.setup },
    preview: project.preview ?? null,
    workflow: await readPassportWorkflow(project),
    conflict_zones: project.conflict_zones,
    append_only: project.append_only ?? [],
    readiness: projectReadiness(project, { kb_pages: kbPages, agents: agentCount(db) }),
    freshness: passportFreshness(db, project.id),
    has_draft: getPassportDraft(db, project.id) !== undefined,
  });
}

// ---------- хранение черновика ----------

export function getPassportDraft(db: DatabaseSync, projectId: number): PassportDraft | undefined {
  const row = db.prepare("SELECT * FROM project_passport_drafts WHERE project_id = ?").get(projectId) as
    | { project_id: number; created: string; engine: string; model: string | null; run_id: number | null; body: string }
    | undefined;
  if (!row) return undefined;
  try {
    return PassportDraftSchema.parse({
      ...(JSON.parse(row.body) as object),
      project_id: row.project_id,
      created: row.created,
      engine: row.engine,
      model: row.model,
      run_id: row.run_id,
    });
  } catch {
    return undefined; // испорченная запись — как будто черновика нет
  }
}

export function savePassportDraft(
  db: DatabaseSync,
  projectId: number,
  meta: { engine: string; model: string | null; run_id: number | null },
  body: PassportDraftBody,
): PassportDraft {
  db.prepare(
    `INSERT INTO project_passport_drafts (project_id, created, engine, model, run_id, body) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET created = excluded.created, engine = excluded.engine, model = excluded.model,
       run_id = excluded.run_id, body = excluded.body`,
  ).run(projectId, nowMinute(), meta.engine, meta.model, meta.run_id, JSON.stringify(body));
  return getPassportDraft(db, projectId)!;
}

export function deletePassportDraft(db: DatabaseSync, projectId: number): boolean {
  return db.prepare("DELETE FROM project_passport_drafts WHERE project_id = ?").run(projectId).changes > 0;
}

/** Значения выбранных полей черновика в виде правки проекта; поля, которых в черновике нет, пропускаются. */
export function draftPatch(draft: PassportDraft, fields: readonly PassportField[]): Pick<UpdateProject, PassportField> {
  const patch: Pick<UpdateProject, PassportField> = {};
  for (const f of fields) {
    if (f === "stack") {
      if (draft.stack) patch.stack = draft.stack.value;
    } else {
      const p = draft[f];
      if (p) patch[f] = p.value;
    }
  }
  return patch;
}

// ---------- черновик: материал и разбор ответа ----------

function readClipped(file: string): string | null {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.length > MATERIAL_FILE_MAX ? `${text.slice(0, MATERIAL_FILE_MAX)}\n…(обрезано)` : text;
  } catch {
    return null;
  }
}

/** Что модель узнаёт о репозитории: только чтение. */
export async function repoMaterial(project: Pick<Project, "path" | "main_branch">): Promise<string> {
  const root = project.path;
  const parts: string[] = [];
  const names = (() => {
    try {
      return fs.readdirSync(root);
    } catch {
      return [] as string[];
    }
  })();
  const readme = names.filter((n) => /^readme(\.[a-z]+)?$/i.test(n)).sort()[0];
  const files = [...(readme ? [readme] : []), "CLAUDE.md", "AGENTS.md"];
  for (const f of files) {
    const text = readClipped(path.join(root, f));
    if (text !== null && text.trim() !== "") parts.push(`### ${f}\n${text.trim()}`);
  }
  try {
    const found = detectStack(root).stacks.map((s) => `${s.dir === "" ? "." : s.dir}: ${s.kind} (${s.why})`);
    if (found.length > 0) parts.push(`### Манифесты (стек)\n${found.join("\n")}`);
  } catch {
    /* осмотр стека — не повод отказать */
  }
  try {
    const docs = fs.readdirSync(path.join(root, "docs")).sort().slice(0, DOCS_MAX);
    if (docs.length > 0) parts.push(`### docs/\n${docs.join("\n")}`);
  } catch {
    /* папки docs нет */
  }
  try {
    const r = await git(root, ["log", "--merges", `-${MERGES_MAX}`, "--format=%s", "--end-of-options", project.main_branch]);
    const subjects = r.code === 0 ? r.stdout.split("\n").filter((l) => l.trim() !== "") : [];
    if (subjects.length > 0) parts.push(`### Последние слияния\n${subjects.join("\n")}`);
  } catch {
    /* истории нет */
  }
  return parts.length > 0 ? parts.join("\n\n") : "(в репозитории нет README, CLAUDE.md, AGENTS.md, манифестов и docs/)";
}

export function passportDraftPrompt(o: { project: Pick<Project, "name">; material: string; instruction?: string }): string {
  return [
    ...(o.instruction && o.instruction.trim() !== "" ? [o.instruction.trim(), ""] : []),
    `Ты пишешь черновик паспорта проекта «${o.project.name}» — то, что агент и человек должны знать о нём до первой задачи.`,
    "Репозиторий уже прочитан за тебя (ниже); ничего не меняй и не запускай команд.",
    "",
    "Ответь одним JSON-объектом, без пояснений вокруг. Поля (все необязательные — пропусти то, что не следует из материала):",
    '{"description":{"value":"что за проект, 1-3 предложения","why":"почему так"},',
    ' "stack":{"value":["язык","фреймворк"],"why":"…"},',
    ' "goal":{"value":"к чему идёт проект сейчас","why":"…"},',
    ' "rules":{"value":"правила, которые агент не должен нарушать","why":"…"},',
    ' "done":{"value":["пункт «готово, когда»"],"why":"…"}}',
    "К каждому полю обязательно «why» — на что в материале ты опираешься. Не выдумывай то, чего в материале нет.",
    "",
    "Материал репозитория:",
    o.material,
  ].join("\n");
}

/** JSON-объект из ответа модели (допускает ограду ```json и текст вокруг); не разобрался — null. */
export function parseDraftReply(text: string): PassportDraftBody | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  // каждое поле разбирается отдельно: одно кривое не отменяет остальные
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(PassportDraftBodySchema.shape) as (keyof PassportDraftBody)[]) {
    const one = PassportDraftBodySchema.shape[key].safeParse((raw as Record<string, unknown>)[key]);
    if (one.success && one.data !== undefined) out[key] = one.data;
  }
  return Object.keys(out).length > 0 ? (out as PassportDraftBody) : null;
}

export { WORKFLOW_PATH };
