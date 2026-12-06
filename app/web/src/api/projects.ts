import {
  CreateProjectSchema,
  DemoProjectResultSchema,
  DirListingSchema,
  GitGuardViewSchema,
  KitImportResultSchema,
  ProjectInspectionSchema,
  ProjectOverviewSchema,
  ProjectSchema,
  ProjectWorkflowSchema,
  TryCheckResultSchema,
  TryCheckSchema,
} from "@sheberhana/shared";
import type {
  DirListing,
  GitGuardView,
  KitImportResult,
  Project,
  ProjectInspection,
  ProjectOverview,
  TryCheckResult,
  UpdateProject,
} from "@sheberhana/shared";
import type { DemoProjectRequest, DemoProjectResult } from "@sheberhana/shared";
import { P, enc, list, request } from "./client.ts";

// --- проекты

/** Входные типы схем (с `default` поля необязательны) — то, что сайт отправляет в теле. */
export type CreateProjectInput = (typeof CreateProjectSchema)["_zod"]["input"];
export type TryCheckInput = (typeof TryCheckSchema)["_zod"]["input"];

const arch = (archived: boolean) => (archived ? "?archived=1" : "");

/** `object` — чтобы функцию можно было отдать в `queryFn` напрямую (react-query передаёт туда контекст); архив — только при `true`. */
export const listProjects = (archived: boolean | object = false): Promise<Project[]> =>
  request(list(ProjectSchema), "GET", `/api/projects${arch(archived === true)}`);
export const listProjectOverview = (archived = false): Promise<ProjectOverview[]> =>
  request(list(ProjectOverviewSchema), "GET", `/api/projects/overview${arch(archived)}`);
export const setProjectArchived = (pid: number, archived: boolean): Promise<Project> =>
  request(ProjectSchema, "PATCH", P(pid), { archived });
export const listDirs = (path?: string): Promise<DirListing> =>
  request(DirListingSchema, "GET", `/api/fs/dirs${path === undefined ? "" : `?path=${enc(path)}`}`);
export const inspectProject = (path: string): Promise<ProjectInspection> =>
  request(ProjectInspectionSchema, "POST", "/api/projects/inspect", { path });
export const tryCheck = (body: TryCheckInput): Promise<TryCheckResult> =>
  request(TryCheckResultSchema, "POST", "/api/projects/try-check", body);
export const importKit = (pid: number): Promise<KitImportResult> =>
  request(KitImportResultSchema, "POST", `${P(pid)}/import-kit`);
export const getProject = (pid: number): Promise<Project> => request(ProjectSchema, "GET", P(pid));
export const getProjectWorkflow = (pid: number) => request(ProjectWorkflowSchema, "GET", `${P(pid)}/workflow`);
export const createProject = (body: CreateProjectInput): Promise<Project> =>
  request(ProjectSchema, "POST", "/api/projects", body);
/** Пробный проект первого запуска: репозиторий в ~/sheberhana-demo, пробная задача и исполнитель на неё. */
export const createDemoProject = (body: Partial<DemoProjectRequest> = {}): Promise<DemoProjectResult> =>
  request(DemoProjectResultSchema, "POST", "/api/projects/demo", body);
export const updateProject = (pid: number, body: UpdateProject): Promise<Project> =>
  request(ProjectSchema, "PATCH", P(pid), body);

/** Сторож git проекта: что в настройке репозитория изменилось с подтверждённого набора. */
export const getGitGuard = (pid: number): Promise<GitGuardView> => request(GitGuardViewSchema, "GET", `${P(pid)}/git-guard`);
/** Подтвердить текущую настройку git: она становится доверенной, отказ «не удалось создать worktree» уходит. */
export const acceptGitGuard = (pid: number): Promise<GitGuardView> => request(GitGuardViewSchema, "POST", `${P(pid)}/git-guard/accept`);

export const projectsKeys = {
  projects: () => ["projects"] as const,
  project: (pid: number) => ["projects", pid] as const,
  projectWorkflow: (pid: number) => ["projects", pid, "workflow"] as const,
  gitGuard: (pid: number) => ["projects", pid, "git-guard"] as const,
  projectOverview: (archived: boolean) => ["projects", "overview", archived] as const,
  dirs: (path?: string) => (path === undefined ? (["dirs"] as const) : (["dirs", path] as const)),
  inspect: (path: string) => ["inspect", path] as const,
};
