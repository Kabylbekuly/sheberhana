import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  CreateProjectSchema,
  DirListingSchema,
  InspectRequestSchema,
  KB_OWNER,
  KitImportResultSchema,
  ProjectInspectionSchema,
  ProjectOverviewSchema,
  ProjectSchema,
  ProjectSummarySchema,
  ProjectWorkflowSchema,
  WORKFLOW_PATH,
  projectReadiness,
  TryCheckResultSchema,
  TryCheckSchema,
  UpdateProjectSchema,
} from "@sheberhana/shared";
import type { Project } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { nowMinute } from "../core/time.ts";
import { parseWorkflow, readWorkflowSource } from "../core/workflow.ts";
import { getProject, getProjectByPath, insertProject, listProjects, updateProject } from "../db/projects.ts";
import { listRoles } from "../db/roles.ts";
import { withTx } from "../db/tx.ts";
import { resetGitTrust } from "../git/guard.ts";
import { ensureStarterPages } from "../kb/starter.ts";
import { agentCount, countsByProject, kbPagesByProject } from "../overview/projects.ts";
import { buildSummary } from "../overview/summary.ts";
import { listDirs } from "../projects/dirs.ts";
import { inspectRepo } from "../projects/inspect.ts";
import { importKitTasks, readKitBoard } from "../projects/kit.ts";
import { tryCheck } from "../projects/try-check.ts";
import type { Pool } from "../runner/pool.ts";
import { parseBody } from "./errors.ts";
import { actorOf } from "./users.ts";
import { createGithub, type Github } from "../git/github.ts";

function bad(msg: string): BoardError {
  return new BoardError("bad_request", msg);
}

/** Путь уже занят другим проектом (exceptId — сам редактируемый проект) → 409. */
function checkFree(db: DatabaseSync, real: string, exceptId?: number): void {
  const other = getProjectByPath(db, real);
  if (!other || other.id === exceptId) return;
  const tail = other.archived ? ", он отключён — верните его в списке проектов" : "";
  throw new BoardError("conflict", `Папка уже подключена как проект «${other.name}»${tail}`);
}

function checkRepoRoot(p: string): string {
  if (!path.isAbsolute(p)) throw bad("Путь должен начинаться с «/»");
  let real: string;
  try {
    real = fs.realpathSync(p);
  } catch {
    throw bad(`Папки ${p} нет`);
  }
  if (!fs.statSync(real).isDirectory()) throw bad(`${p} — не папка`);
  let top: string;
  try {
    top = execFileSync("git", ["-C", real, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    top = fs.realpathSync(top);
  } catch {
    throw bad(`${p} — не git-репозиторий (нет .git)`);
  }
  if (top !== real) throw bad(`${p} — подпапка репозитория, подключите корень: ${top}`);
  return real;
}

function projectId(raw: string): number {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
  return id;
}

function mustGet(db: DatabaseSync, id: number): Project {
  const p = getProject(db, id);
  if (!p) throw new BoardError("not_found", `Проект ${id} не найден`);
  return p;
}

function currentBranch(dir: string): string | null {
  try {
    const out = execFileSync("git", ["-C", dir, "symbolic-ref", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out === "" ? null : out;
  } catch {
    return null;
  }
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerProjects(app, { db: ctx.db, pool: ctx.pool });
}

export function registerProjects(app: FastifyInstance, opts: { db: DatabaseSync; pool?: Pool; github?: Github }): void {
  const { db, pool } = opts;
  const github = opts.github ?? createGithub();
  async function checkPr(mode: string | undefined, repo: string): Promise<void> {
    if (mode !== "pr") return;
    try { await github.available(repo); } catch (e) { throw bad(String(e)); }
  }
  const liveRunners = (pid: number): number => (pool ? pool.list(pid).filter((r) => r.alive).length : 0);
  const visible = (q: { archived?: string }): Project[] => listProjects(db).filter((p) => q.archived === "1" || !p.archived);

  app.get("/api/fs/dirs", async (req) => {
    const { path: p } = req.query as { path?: string };
    return DirListingSchema.parse(listDirs(p === "" ? undefined : p));
  });

  app.post("/api/projects/inspect", async (req) => {
    const { path: p } = parseBody(InspectRequestSchema, req.body);
    return ProjectInspectionSchema.parse(await inspectRepo(p, { findByPath: (x) => getProjectByPath(db, x) }));
  });

  app.post("/api/projects/try-check", async (req) => {
    const data = parseBody(TryCheckSchema, req.body);
    const root = checkRepoRoot(data.path);
    return TryCheckResultSchema.parse(await tryCheck(root, data.check, { timeoutSec: data.timeout_sec }));
  });

  app.get("/api/projects", async (req) => visible(req.query as { archived?: string }).map((p) => ProjectSchema.parse(p)));

  app.get("/api/projects/overview", async (req) => {
    const counts = countsByProject(db);
    const kbPages = kbPagesByProject(db);
    const agents = agentCount(db);
    return visible(req.query as { archived?: string }).map((p) => {
      const exists = fs.existsSync(p.path);
      return ProjectOverviewSchema.parse({
        ...p,
        path_exists: exists,
        current_branch: exists ? currentBranch(p.path) : null,
        counts: counts.get(p.id) ?? { draft: 0, new: 0, work: 0, review: 0, hold: 0, done: 0, old: 0 },
        runners: liveRunners(p.id),
        readiness: projectReadiness(p, { kb_pages: kbPages.get(p.id) ?? 0, agents }),
      });
    });
  });

  // команда подготовки рабочей копии исполняется на машине: задать, изменить и очистить её может только владелец
  // с машины (actorOf по запросу, не по телу). Предложения inspect/kit сами setup не записывают. Телефон — закрыто намеренно.
  function requireOwnerForSetup(req: FastifyRequest): void {
    if (actorOf(req, db).kind !== "owner") throw new BoardError("forbidden", "команду подготовки проекта меняет только владелец с машины");
  }

  app.post("/api/projects", async (req, reply) => {
    const data = parseBody(CreateProjectSchema, req.body);
    if (data.setup.trim() !== "") requireOwnerForSetup(req);
    data.path = checkRepoRoot(data.path);
    checkFree(db, data.path);
    await checkPr(data.merge_mode, data.path);
    const project = insertProject(db, data, nowMinute());
    ensureStarterPages(db, project.id, { name: KB_OWNER, kind: "owner" });
    setAuditMeta(req, { project_id: project.id, target: `project:${project.id}`, details: { name: project.name } });
    reply.code(201);
    return ProjectSchema.parse(project);
  });

  app.get<{ Params: { id: string } }>("/api/projects/:id", async (req) => {
    return ProjectSchema.parse(mustGet(db, projectId(req.params.id)));
  });

  app.get<{ Params: { id: string } }>("/api/projects/:id/summary", async (req) => {
    const id = mustGet(db, projectId(req.params.id)).id;
    return ProjectSummarySchema.parse(buildSummary(db, id, { runners: pool ? pool.list(id) : [] }));
  });

  // правила процесса: .sheberhana/WORKFLOW.md главной ветки — разобранный файл и ошибки разбора; файла нет — exists false
  app.get<{ Params: { id: string } }>("/api/projects/:id/workflow", async (req) => {
    const project = mustGet(db, projectId(req.params.id));
    let src: string | null = null;
    let readError = "";
    try {
      src = fs.existsSync(project.path) ? await readWorkflowSource(project.path, project.main_branch) : null;
    } catch (e) {
      readError = `файл не прочитан: ${e instanceof Error ? e.message : String(e)}`;
    }
    const parsed = src === null ? null : parseWorkflow(src);
    return ProjectWorkflowSchema.parse({
      path: WORKFLOW_PATH,
      branch: project.main_branch,
      exists: parsed !== null,
      workflow: parsed?.workflow ?? null,
      errors: readError ? [readError] : (parsed?.errors ?? []),
    });
  });

  app.post<{ Params: { id: string } }>("/api/projects/:id/import-kit", async (req) => {
    const project = mustGet(db, projectId(req.params.id));
    if (!fs.existsSync(project.path) || !fs.statSync(project.path).isDirectory()) {
      throw bad(`Папка проекта не найдена: ${project.path}`);
    }
    if (!readKitBoard(project.path)) throw bad("В репозитории нет доски kit (папки sheberhana/)");
    return KitImportResultSchema.parse(importKitTasks(db, project.id, project.path));
  });

  app.patch<{ Params: { id: string } }>("/api/projects/:id", async (req) => {
    const id = projectId(req.params.id);
    const before = mustGet(db, id);
    const patch = parseBody(UpdateProjectSchema, req.body);
    // та же команда (в том числе повторно присланная целиком) — не изменение
    if (patch.setup !== undefined && patch.setup !== before.setup) requireOwnerForSetup(req);
    if (patch.path !== undefined) {
      patch.path = checkRepoRoot(patch.path);
      checkFree(db, patch.path, id);
    }
    if (patch.area_roles) {
      const known = new Set(listRoles(db).map((r) => r.key));
      const unknown = [...new Set(Object.values(patch.area_roles))].filter((k) => !known.has(k));
      if (unknown.length > 0) throw bad(`Нет ролей: ${unknown.join(", ")}`);
    }
    if (patch.merge_mode === "pr" || (before.merge_mode === "pr" && patch.path !== undefined)) {
      await checkPr("pr", patch.path ?? before.path);
    }
    if (patch.archived === true) {
      const n = liveRunners(id);
      if (n > 0) throw new BoardError("conflict", `Сначала остановите исполнителей проекта (${n})`);
    }
    // новый path и сброс доверия git — одной транзакцией; тот же путь и другие поля доверие не трогают
    const project = withTx(db, () => {
      const updated = updateProject(db, id, patch);
      if (!updated) throw new BoardError("not_found", `Проект ${id} не найден`);
      if (patch.path !== undefined && patch.path !== before.path) resetGitTrust(db, id, updated.path);
      return updated;
    });
    // автоплей: включили (false → true) — сразу взять очередь в работу
    if (patch.auto_start === true && !before.auto_start) pool?.kickProject(id);
    setAuditMeta(req, { project_id: project.id, target: `project:${project.id}`, details: { fields: Object.keys(patch) } });
    return ProjectSchema.parse(project);
  });
}
