import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_MAX_RUNNERS, DEFAULT_REVIEW_LENSES, DEFAULT_REVIEW_LENSES_FROM, ProjectPreviewSchema, ProjectSchema } from "@sheberhana/shared";
import type { CreateProject, LensKey, Project, ProjectPreview, TaskCounts, UpdateProject } from "@sheberhana/shared";
import { DEFAULT_AGENT_PICK, DEFAULT_AREA_ROLES } from "../runner/pick-agent.ts";
import type { AreaRoles } from "../runner/pick-agent.ts";
import { setAppendOnly, setChainMode } from "../core/rules.ts";

const AreaRolesSchema = ProjectSchema.shape.area_roles.unwrap();
import { rethrowConflict, withTx } from "./tx.ts";

/** Ключ settings со сроком автоплея проекта (ISO UTC); см. autoplay/service.ts. */
export const autoplayUntilKey = (projectId: number): string => `autoplay_until:${projectId}`;

type Row = Record<string, unknown>;

function toProject(row: Row): Project {
  const project = ProjectSchema.parse({
    id: row.id,
    name: row.name,
    path: row.path,
    main_branch: row.main_branch,
    check: row.check_cmd,
    check_fast: row.check_fast ?? "",
    merge_check: row.merge_check ?? "",
    setup: row.setup,
    clone_paths: jsonList(row.clone_paths),
    conflict_zones: JSON.parse(row.conflict_zones as string),
    commands: JSON.parse(row.commands as string),
    review: row.review === 1,
    auto_merge: row.auto_merge === 1,
    merge_mode: row.merge_mode ?? "local",
    auto_start: row.auto_start === 1,
    ...(row.push_after_merge === 1 ? { push_after_merge: true } : {}),
    ...(row.chain_mode === 1 ? { chain_mode: true } : {}),
    archived: row.archived === 1,
    created: row.created,
    description: row.description ?? "",
    stack: jsonList(row.stack),
    goal: row.goal ?? "",
    rules: row.rules ?? "",
    links: jsonList(row.links),
    max_runners: row.max_runners ?? undefined,
    default_budget_usd: row.default_budget_usd === null ? undefined : row.default_budget_usd,
    agent_pick: row.agent_pick ?? DEFAULT_AGENT_PICK,
    area_roles: areaRolesOf(row.area_roles),
    review_lenses: lensesOf(row.review_lenses),
    review_lenses_from: row.review_lenses_from ?? DEFAULT_REVIEW_LENSES_FROM,
    append_only: appendOnlyOf(row.append_only),
    preview: previewOf(row.preview),
  });
  // правила взятия задач (core/rules.ts) видят свежий список при каждом чтении проекта
  setAppendOnly(project.id, project.append_only ?? []);
  // цепочка вливается локальным слиянием вершины; в режиме PR звенья идут каждое своим PR, как раньше
  setChainMode(project.id, project.chain_mode === true && project.merge_mode !== "pr");
  return project;
}

/** Пути «только дописывать» из колонки: нет колонки или испорченная строка — пусто. */
function appendOnlyOf(v: unknown): string[] {
  if (typeof v !== "string" || v === "") return [];
  try {
    const parsed = AppendOnlySchema.safeParse(JSON.parse(v));
    if (parsed.success) return parsed.data;
  } catch {
    /* испорченная строка — пусто */
  }
  return [];
}

const AppendOnlySchema = ProjectSchema.shape.append_only.unwrap();

/** Предпросмотр из колонки: NULL, нет колонки или испорченная строка — не настроен. */
function previewOf(v: unknown): ProjectPreview | null {
  if (typeof v !== "string" || v === "") return null;
  try {
    const parsed = ProjectPreviewSchema.safeParse(JSON.parse(v));
    if (parsed.success) return parsed.data;
  } catch {
    /* испорченная строка — не настроен */
  }
  return null;
}

const ReviewLensesSchema = ProjectSchema.shape.review_lenses.unwrap();

/** Линзы из колонки: нет колонки (старая база) или испорченная строка — по умолчанию; "[]" — выключены. */
function lensesOf(v: unknown): LensKey[] {
  if (typeof v !== "string" || v === "") return [...DEFAULT_REVIEW_LENSES];
  try {
    const parsed = ReviewLensesSchema.safeParse(JSON.parse(v));
    if (parsed.success) return parsed.data;
  } catch {
    /* испорченная строка — по умолчанию */
  }
  return [...DEFAULT_REVIEW_LENSES];
}

/** Таблица «область → роль» из колонки: пусто или не объект — по умолчанию. */
function areaRolesOf(v: unknown): AreaRoles {
  if (typeof v !== "string" || v === "") return { ...DEFAULT_AREA_ROLES };
  try {
    const parsed = AreaRolesSchema.safeParse(JSON.parse(v));
    if (parsed.success) return parsed.data;
  } catch {
    /* испорченная строка — таблица по умолчанию */
  }
  return { ...DEFAULT_AREA_ROLES };
}

function jsonList(v: unknown): unknown[] {
  if (typeof v !== "string" || v === "") return [];
  const parsed: unknown = JSON.parse(v);
  return Array.isArray(parsed) ? parsed : [];
}

export function getProject(db: DatabaseSync, id: number): Project | undefined {
  const row = db.prepare("SELECT * FROM projects WHERE id = ?").get(id);
  return row ? toProject(row) : undefined;
}

export function getProjectByPath(db: DatabaseSync, path: string): Project | undefined {
  const row = db.prepare("SELECT * FROM projects WHERE path = ?").get(path);
  return row ? toProject(row) : undefined;
}

export function taskCounts(db: DatabaseSync, projectId: number): TaskCounts {
  const counts: TaskCounts = { draft: 0, new: 0, work: 0, review: 0, hold: 0, done: 0, old: 0 };
  const rows = db
    .prepare("SELECT status, COUNT(*) AS n FROM tasks WHERE project_id = ? GROUP BY status")
    .all(projectId) as { status: string; n: number }[];
  for (const r of rows) {
    if (r.status in counts) counts[r.status as keyof TaskCounts] = r.n;
  }
  return counts;
}

export function listProjects(db: DatabaseSync): Project[] {
  return db.prepare("SELECT * FROM projects ORDER BY id").all().map(toProject);
}

export function insertProject(db: DatabaseSync, data: CreateProject, created: string): Project {
  // Без нового поля полагаемся на DEFAULT базы; старые миграционные фикстуры тоже могут создавать проект.
  const cloneValues = data.clone_paths === undefined ? [] : [JSON.stringify(data.clone_paths)];
  let id: number | bigint;
  try {
    id = db
      .prepare(
        `INSERT INTO projects (name, path, main_branch, check_cmd, setup, conflict_zones, commands, review, auto_merge, created,
           description, stack, goal, rules, links, max_runners, default_budget_usd, check_fast${cloneValues.length ? ", clone_paths" : ""})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${cloneValues.length ? ", ?" : ""})`,
      )
      .run(
        data.name,
        data.path,
        data.main_branch,
        data.check,
        data.setup,
        JSON.stringify(data.conflict_zones),
        JSON.stringify(data.commands),
        data.review ? 1 : 0,
        data.auto_merge ? 1 : 0,
        created,
        data.description ?? "",
        JSON.stringify(data.stack ?? []),
        data.goal ?? "",
        data.rules ?? "",
        JSON.stringify(data.links ?? []),
        data.max_runners ?? DEFAULT_MAX_RUNNERS,
        data.default_budget_usd ?? null,
        data.check_fast ?? "",
        ...cloneValues,
      ).lastInsertRowid;
  } catch (err) {
    rethrowConflict(err, `Проект с путём ${data.path}`);
  }
  // линзы, append_only, merge_check — отдельным UPDATE: без них в запросе остаются значения по умолчанию из базы
  const mergeCheck = data.merge_check ?? "";
  if (data.merge_mode !== undefined || data.review_lenses !== undefined || data.review_lenses_from !== undefined ||
      data.append_only !== undefined || data.preview != null || data.chain_mode !== undefined || mergeCheck !== "") {
    updateProject(db, Number(id), {
      ...(mergeCheck !== "" ? { merge_check: mergeCheck } : {}),
      ...(data.merge_mode !== undefined ? { merge_mode: data.merge_mode } : {}),
      ...(data.chain_mode !== undefined ? { chain_mode: data.chain_mode } : {}),
      ...(data.preview != null ? { preview: data.preview } : {}),
      ...(data.append_only !== undefined ? { append_only: data.append_only } : {}),
      ...(data.review_lenses !== undefined ? { review_lenses: data.review_lenses } : {}),
      ...(data.review_lenses_from !== undefined ? { review_lenses_from: data.review_lenses_from } : {}),
    });
  }
  return getProject(db, Number(id))!;
}

export function updateProject(db: DatabaseSync, id: number, patch: UpdateProject): Project | undefined {
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  const add = (col: string, value: string | number | null | undefined): void => {
    if (value === undefined) return;
    sets.push(`${col} = ?`);
    values.push(value);
  };
  add("name", patch.name);
  add("path", patch.path);
  add("main_branch", patch.main_branch);
  add("check_cmd", patch.check);
  add("check_fast", patch.check_fast);
  add("merge_check", patch.merge_check);
  add("setup", patch.setup);
  add("clone_paths", patch.clone_paths === undefined ? undefined : JSON.stringify(patch.clone_paths));
  add("append_only", patch.append_only === undefined ? undefined : JSON.stringify(patch.append_only));
  add("conflict_zones", patch.conflict_zones === undefined ? undefined : JSON.stringify(patch.conflict_zones));
  add("commands", patch.commands === undefined ? undefined : JSON.stringify(patch.commands));
  add("review", patch.review === undefined ? undefined : patch.review ? 1 : 0);
  add("auto_merge", patch.auto_merge === undefined ? undefined : patch.auto_merge ? 1 : 0);
  add("merge_mode", patch.merge_mode);
  add("auto_start", patch.auto_start === undefined ? undefined : patch.auto_start ? 1 : 0);
  add("push_after_merge", patch.push_after_merge === undefined ? undefined : patch.push_after_merge ? 1 : 0);
  add("chain_mode", patch.chain_mode === undefined ? undefined : patch.chain_mode ? 1 : 0);
  add("archived", patch.archived === undefined ? undefined : patch.archived ? 1 : 0);
  add("description", patch.description);
  add("stack", patch.stack === undefined ? undefined : JSON.stringify(patch.stack));
  add("goal", patch.goal);
  add("rules", patch.rules);
  add("links", patch.links === undefined ? undefined : JSON.stringify(patch.links));
  add("max_runners", patch.max_runners);
  add("default_budget_usd", patch.default_budget_usd);
  add("agent_pick", patch.agent_pick);
  add("area_roles", patch.area_roles === undefined ? undefined : patch.area_roles === null ? "" : JSON.stringify(patch.area_roles));
  add("review_lenses", patch.review_lenses === undefined ? undefined : JSON.stringify(patch.review_lenses));
  add("review_lenses_from", patch.review_lenses_from);
  if (patch.preview !== undefined) {
    sets.push("preview = ?");
    values.push(patch.preview === null ? null : JSON.stringify(patch.preview));
  }
  if (sets.length > 0) {
    try {
      withTx(db, () => {
        db.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
        // любое явное включение или выключение (в том числе старым PATCH) не оставляет прежний срок автоплея
        if (patch.auto_start !== undefined) db.prepare("DELETE FROM settings WHERE key = ?").run(autoplayUntilKey(id));
      });
    } catch (err) {
      rethrowConflict(err, `Проект с путём ${patch.path}`);
    }
  }
  return getProject(db, id);
}
