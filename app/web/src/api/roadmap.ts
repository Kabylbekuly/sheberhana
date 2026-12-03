import { RoadmapImportResultSchema, RoadmapItemSchema, RoadmapTreeSchema, TaskRoadmapSchema } from "@sheberhana/shared";
import type {
  CreateRoadmapItem,
  RoadmapImportResult,
  RoadmapItem,
  RoadmapOrder,
  RoadmapTree,
  TaskRoadmap,
  UpdateRoadmapItem,
} from "@sheberhana/shared";
import { P, T, obj, request, requestEmpty, strings } from "./client.ts";

// --- дорожная карта проекта: версии, вехи, задачи в них, релиз, импорт

const R = (pid: number) => `${P(pid)}/roadmap`;

export interface RoadmapTasksResult {
  tasks: string[];
}
const RoadmapTasksResultSchema = obj<RoadmapTasksResult>({ tasks: strings });

export interface RoadmapReleaseResult {
  item: RoadmapItem;
  tag: string;
  /** невлитые задачи, без которых версию выпустили (`force`) */
  forced: string[];
}
const RoadmapReleaseResultSchema = obj<RoadmapReleaseResult>({
  item: RoadmapItemSchema,
  tag: { parse: (x) => String(x) },
  forced: strings,
});

export const getRoadmap = (pid: number): Promise<RoadmapTree> => request(RoadmapTreeSchema, "GET", R(pid));
export const createRoadmapItem = (pid: number, body: CreateRoadmapItem): Promise<RoadmapItem> =>
  request(RoadmapItemSchema, "POST", R(pid), body);
export const updateRoadmapItem = (pid: number, item: number, body: UpdateRoadmapItem): Promise<RoadmapItem> =>
  request(RoadmapItemSchema, "PATCH", `${R(pid)}/${item}`, body);
export const deleteRoadmapItem = (pid: number, item: number): Promise<void> => requestEmpty("DELETE", `${R(pid)}/${item}`);
/** Порядок соседей целиком: все версии (`parent_id: null`) или все вехи одной версии. Ответ — новое дерево. */
export const orderRoadmap = (pid: number, body: RoadmapOrder): Promise<RoadmapTree> =>
  request(RoadmapTreeSchema, "PUT", `${R(pid)}/order`, body);
/** Набор задач версии или вехи целиком: прежние связи элемента заменяются. */
export const setRoadmapTasks = (pid: number, item: number, tasks: string[]): Promise<RoadmapTasksResult> =>
  request(RoadmapTasksResultSchema, "PUT", `${R(pid)}/${item}/tasks`, { tasks });
/** Релиз версии: тег `v<key>` и список изменений. `force` — выпустить, хотя есть невлитые задачи. */
export const releaseRoadmapVersion = (pid: number, item: number, force = false): Promise<RoadmapReleaseResult> =>
  request(RoadmapReleaseResultSchema, "POST", `${R(pid)}/${item}/release`, force ? { force: true } : {});
export const importRoadmap = (pid: number, markdown: string): Promise<RoadmapImportResult> =>
  request(RoadmapImportResultSchema, "POST", `${R(pid)}/import`, { markdown });
/** Где задача лежит на карте: версия или веха и её версия. */
export const getTaskRoadmap = (pid: number, id: string): Promise<TaskRoadmap> =>
  request(TaskRoadmapSchema, "GET", `${T(pid, id)}/roadmap`);

export const roadmapKeys = {
  roadmap: (pid: number) => ["roadmap", pid] as const,
  taskRoadmap: (pid: number, id: string) => ["roadmap", pid, "task", id] as const,
};
