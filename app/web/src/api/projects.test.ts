import { afterEach, expect, test, vi } from "vitest";
import { ProjectInspectionSchema, ProjectOverviewSchema, ProjectSchema } from "@sheberhana/shared";
import * as api from "./projects.ts";
import { fetchHealth } from "./health.ts";
import { qk } from "./index.ts";
import { P, checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";
import {
  dirListing,
  inspection,
  kitImportResult,
  project,
  projectOverview,
  readiness,
  tryCheckResult,
} from "../test/fixtures.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

checkCases([
  ["listProjects", () => api.listProjects(), "GET", "/api/projects", undefined, [project()]],
  ["listProjects archived", () => api.listProjects(true), "GET", "/api/projects?archived=1", undefined, [project({ archived: true })]],
  ["listProjectOverview", () => api.listProjectOverview(), "GET", "/api/projects/overview", undefined, [projectOverview()]],
  ["listProjectOverview archived", () => api.listProjectOverview(true), "GET", "/api/projects/overview?archived=1", undefined,
    [projectOverview({ archived: true })]],
  ["setProjectArchived true", () => api.setProjectArchived(1, true), "PATCH", P, { archived: true }, project({ archived: true })],
  ["setProjectArchived false", () => api.setProjectArchived(1, false), "PATCH", P, { archived: false }, project()],
  ["listDirs", () => api.listDirs(), "GET", "/api/fs/dirs", undefined, dirListing()],
  ["listDirs path", () => api.listDirs("/work/Мои проекты"), "GET",
    `/api/fs/dirs?path=${encodeURIComponent("/work/Мои проекты")}`, undefined, dirListing()],
  ["inspectProject", () => api.inspectProject("/work/alpha"), "POST", "/api/projects/inspect", { path: "/work/alpha" }, inspection()],
  ["tryCheck", () => api.tryCheck({ path: "/work/alpha", check: "npm test" }), "POST", "/api/projects/try-check",
    { path: "/work/alpha", check: "npm test" }, tryCheckResult()],
  ["tryCheck timeout", () => api.tryCheck({ path: "/work/alpha", check: "npm test", timeout_sec: 30 }), "POST",
    "/api/projects/try-check", { path: "/work/alpha", check: "npm test", timeout_sec: 30 }, tryCheckResult({ ok: false, code: 1 })],
  ["importKit", () => api.importKit(1), "POST", `${P}/import-kit`, undefined, kitImportResult()],
  ["getProject", () => api.getProject(1), "GET", P, undefined, project()],
  ["createProject", () => api.createProject({ name: "a", path: "/a" }), "POST", "/api/projects", { name: "a", path: "/a" }, project()],
  ["updateProject", () => api.updateProject(1, { review: true }), "PATCH", P, { review: true }, project()],
  ["fetchHealth", () => fetchHealth(), "GET", "/api/health", undefined,
    { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 1, db: { schemaVersion: 1 } }],
]);

test("ответ не по схеме — ошибка", async () => {
  mockApi({ "GET /api/projects/1": { id: "один" } });
  await expect(api.getProject(1)).rejects.toThrow();
});

test("новые ответы не по схеме — ошибка", async () => {
  mockApi({ "GET /api/fs/dirs": { path: "/work" } });
  await expect(api.listDirs()).rejects.toThrow();
  mockApi({ "POST /api/projects/inspect": { path: "/a", exists: true } });
  await expect(api.inspectProject("/a")).rejects.toThrow();
  mockApi({ "POST /api/projects/try-check": { ok: "да" } });
  await expect(api.tryCheck({ path: "/a", check: "x" })).rejects.toThrow();
  mockApi({ "POST /api/projects/1/import-kit": { imported: 1 } });
  await expect(api.importKit(1)).rejects.toThrow();
  mockApi({ "GET /api/projects/overview": [{ id: 1 }] });
  await expect(api.listProjectOverview()).rejects.toThrow();
});

test("listProjects как queryFn (контекст вместо аргумента) — без archived", async () => {
  const { calls } = mockApi({ "GET /api/projects": [] });
  await (api.listProjects as (ctx: object) => Promise<unknown>)({ queryKey: [] });
  expect(calls[0]?.url).toBe("/api/projects");
});

test("образцы проходят схемы", () => {
  expect(() => ProjectSchema.parse(project())).not.toThrow();
  expect(() => ProjectInspectionSchema.parse(inspection())).not.toThrow();
  expect(() => ProjectOverviewSchema.parse(projectOverview())).not.toThrow();
});

test("паспорт и готовность проекта: образцы проходят схемы, готовность считается по пунктам", () => {
  const p = ProjectSchema.parse(project({ description: "d", stack: ["node"], links: [{ label: "Репозиторий", url: "https://x.y" }] }));
  expect(p.max_runners).toBe(2);
  expect(p.links).toEqual([{ label: "Репозиторий", url: "https://x.y" }]);
  const o = ProjectOverviewSchema.parse(projectOverview({ readiness: readiness(["description", "rules"]) }));
  expect(o.readiness).toMatchObject({ done: 4, total: 6 });
  expect(o.readiness?.items.filter((i) => !i.done).map((i) => i.key)).toEqual(["description", "rules"]);
});

test("updateProject отправляет поля паспорта", async () => {
  const { calls } = mockApi({ [`PATCH ${P}`]: project() });
  await api.updateProject(1, { description: "d", max_runners: 3, default_budget_usd: null });
  expect(calls[0]).toMatchObject({ method: "PATCH", url: P, body: { description: "d", max_runners: 3, default_budget_usd: null } });
});

test("ключи запросов подключения проекта", () => {
  expect(qk.projectOverview(true)).toEqual(["projects", "overview", true]);
  expect(qk.projectOverview(false).slice(0, 1)).toEqual(qk.projects());
  expect(qk.dirs()).toEqual(["dirs"]);
  expect(qk.dirs("/a")).toEqual(["dirs", "/a"]);
  expect(qk.inspect("/a")).toEqual(["inspect", "/a"]);
});
