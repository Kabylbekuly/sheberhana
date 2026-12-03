import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import {
  CreateRoadmapItemSchema,
  RoadmapImportSchema,
  RoadmapOrderSchema,
  RoadmapReleaseSchema,
  RoadmapTasksSchema,
  TaskIdSchema,
  UpdateRoadmapItemSchema,
} from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import {
  createRoadmapItem,
  deleteRoadmapItemChecked,
  importRoadmap,
  orderRoadmap,
  releaseVersion,
  requireItem,
  roadmapTree,
  setRoadmapTasks,
  taskRoadmap,
  updateRoadmapItemChecked,
} from "../core/roadmap.ts";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import type { MergeQueue } from "../runner/merge-queue.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerRoadmap(app, { db: ctx.db, mergeQueue: ctx.mergeQueue });
}

type P = { Params: { pid: string } };
type PI = { Params: { pid: string; item: string } };
type PT = { Params: { pid: string; id: string } };

/** Дорожная карта проекта: /api/projects/:pid/roadmap. Изменения пишутся в журнал действием roadmap.*. */
export function registerRoadmap(
  app: FastifyInstance,
  opts: { db: DatabaseSync; now?: () => string; mergeQueue?: Pick<MergeQueue, "exclusive"> },
): void {
  const { db, mergeQueue } = opts;
  const now = opts.now ?? (() => nowSecond());

  function projectId(raw: string): number {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id) || !getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return id;
  }

  function itemId(raw: string): number {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `Элемент карты ${raw} не найден`);
    return id;
  }

  app.get<P>("/api/projects/:pid/roadmap", async (req) => roadmapTree(db, projectId(req.params.pid)));

  app.get<PI>("/api/projects/:pid/roadmap/:item", async (req) => {
    const pid = projectId(req.params.pid);
    const id = requireItem(db, pid, itemId(req.params.item)).id;
    const tree = roadmapTree(db, pid);
    for (const v of tree.versions) {
      if (v.id === id) return v;
      const m = v.milestones.find((x) => x.id === id);
      if (m) return m;
    }
    throw new BoardError("not_found", `Элемент карты ${id} не найден`);
  });

  app.post<P>("/api/projects/:pid/roadmap", async (req, reply) => {
    const pid = projectId(req.params.pid);
    const data = parseBody(CreateRoadmapItemSchema, req.body);
    const created = createRoadmapItem(db, pid, data, now());
    setAuditMeta(req, { action: `roadmap.${created.kind}_create`, target: `roadmap:${created.id}`, details: { key: created.key, title: created.title } });
    reply.code(201);
    return created;
  });

  app.patch<PI>("/api/projects/:pid/roadmap/:item", async (req) => {
    const pid = projectId(req.params.pid);
    const data = parseBody(UpdateRoadmapItemSchema, req.body);
    const updated = updateRoadmapItemChecked(db, pid, itemId(req.params.item), data, now());
    setAuditMeta(req, { action: "roadmap.update", target: `roadmap:${updated.id}`, details: { fields: Object.keys(data) } });
    return updated;
  });

  app.delete<PI>("/api/projects/:pid/roadmap/:item", async (req, reply) => {
    const pid = projectId(req.params.pid);
    const item = requireItem(db, pid, itemId(req.params.item));
    deleteRoadmapItemChecked(db, pid, item.id);
    setAuditMeta(req, { action: "roadmap.delete", target: `roadmap:${item.id}`, details: { kind: item.kind, key: item.key, title: item.title } });
    reply.code(204);
  });

  app.put<P>("/api/projects/:pid/roadmap/order", async (req) => {
    const pid = projectId(req.params.pid);
    const data = parseBody(RoadmapOrderSchema, req.body);
    orderRoadmap(db, pid, data, now());
    setAuditMeta(req, { action: "roadmap.order", target: `project:${pid}`, details: { parent_id: data.parent_id, ids: data.ids } });
    return roadmapTree(db, pid);
  });

  app.put<PI>("/api/projects/:pid/roadmap/:item/tasks", async (req) => {
    const pid = projectId(req.params.pid);
    const data = parseBody(RoadmapTasksSchema, req.body);
    const id = itemId(req.params.item);
    const tasks = setRoadmapTasks(db, pid, id, data.tasks, now());
    setAuditMeta(req, { action: "roadmap.tasks", target: `roadmap:${id}`, details: { tasks } });
    return { item_id: id, tasks };
  });

  app.post<PI>("/api/projects/:pid/roadmap/:item/release", async (req) => {
    const pid = projectId(req.params.pid);
    const data = parseBody(RoadmapReleaseSchema, req.body ?? {});
    // коммит раздела CHANGELOG.md и тег — под замком очереди слияния проекта: слияние задачи не встанет между ними
    const serialize = mergeQueue ? <T>(job: () => Promise<T>) => mergeQueue.exclusive(pid, job) : undefined;
    const r = await releaseVersion(db, pid, itemId(req.params.item), { force: data.force, time: now(), serialize });
    setAuditMeta(req, {
      action: "roadmap.release",
      target: `roadmap:${r.item.id}`,
      details: { tag: r.tag, forced: r.forced },
    });
    return r;
  });

  app.post<P>("/api/projects/:pid/roadmap/import", async (req) => {
    const pid = projectId(req.params.pid);
    const data = parseBody(RoadmapImportSchema, req.body);
    const r = importRoadmap(db, pid, data.markdown, now());
    setAuditMeta(req, { action: "roadmap.import", target: `project:${pid}`, details: { created: r.created, updated: r.updated } });
    return r;
  });

  app.get<PT>("/api/projects/:pid/tasks/:id/roadmap", async (req) => {
    const pid = projectId(req.params.pid);
    const id = TaskIdSchema.safeParse(req.params.id);
    if (!id.success) throw new BoardError("not_found", `Задача ${req.params.id} не найдена`);
    return taskRoadmap(db, pid, id.data);
  });
}
