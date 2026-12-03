import {
  OrchestraDetailSchema,
  OrchestraListItemSchema,
  OrchestraMessageSchema,
  OrchestraRoleSchema,
  OrchestraSchema,
  OrchestraTeamRoleSchema,
} from "@sheberhana/shared";
import type {
  CreateOrchestraInput,
  Orchestra,
  OrchestraDetail,
  OrchestraKind,
  OrchestraListItem,
  OrchestraMessage,
  OrchestraRole,
  OwnerMessageInput,
  RebuildOrchestraInput,
  UpdateOrchestra,
  UpdateOrchestraRole,
} from "@sheberhana/shared";
import { P, enc, list, request, requestEmpty } from "./client.ts";

// --- оркестр

/** Тело добавления роли оркестра: роль команды (`OrchestraTeamRoleSchema`), `why` можно не указывать. */
export type AddOrchestraRoleInput = Omit<(typeof OrchestraTeamRoleSchema)["_zod"]["input"], "why"> & { why?: string };

const O = (id: number) => `/api/orchestras/${id}`;

export const createOrchestra = (pid: number, body: CreateOrchestraInput): Promise<Orchestra> =>
  request(OrchestraSchema, "POST", `${P(pid)}/orchestras`, body);
/** Оркестры проекта; `kind` — только сборки (`build`) или только чаты идей (`idea`). */
export const listOrchestras = (pid: number, kind?: OrchestraKind): Promise<OrchestraListItem[]> =>
  request(list(OrchestraListItemSchema), "GET", `${P(pid)}/orchestras${kind === undefined ? "" : `?kind=${kind}`}`);
/** «Передать в оркестр» из итога идеи: новый оркестр вида `build`; без `goal` цель берётся из идеи. */
export const ideaToOrchestra = (id: number, goal?: string): Promise<Orchestra> =>
  request(OrchestraSchema, "POST", `${O(id)}/to-orchestra`, goal === undefined ? {} : { goal });
/** Оркестр со сборкой чата: без `build` — последняя сборка. */
export const getOrchestra = (id: number, build?: number): Promise<OrchestraDetail> =>
  request(OrchestraDetailSchema, "GET", `${O(id)}${build === undefined ? "" : `?build=${build}`}`);
export const sendOrchestraMessage = (id: number, body: OwnerMessageInput): Promise<OrchestraMessage> =>
  request(OrchestraMessageSchema, "POST", `${O(id)}/messages`, body);
export const approveOrchestraTeam = (id: number): Promise<OrchestraDetail> =>
  request(OrchestraDetailSchema, "POST", `${O(id)}/team/approve`, {});
export const addOrchestraRole = (id: number, body: AddOrchestraRoleInput): Promise<OrchestraRole> =>
  request(OrchestraRoleSchema, "POST", `${O(id)}/roles`, body);
export const updateOrchestraRole = (id: number, key: string, body: UpdateOrchestraRole): Promise<OrchestraRole> =>
  request(OrchestraRoleSchema, "PATCH", `${O(id)}/roles/${enc(key)}`, body);
/** Убрать роль из команды; сервис отвечает 204 без тела. */
export const deleteOrchestraRole = (id: number, key: string): Promise<void> =>
  requestEmpty("DELETE", `${O(id)}/roles/${enc(key)}`);
export const pauseOrchestra = (id: number): Promise<Orchestra> => request(OrchestraSchema, "POST", `${O(id)}/pause`, {});
export const resumeOrchestra = (id: number): Promise<Orchestra> =>
  request(OrchestraSchema, "POST", `${O(id)}/resume`, {});
export const stopOrchestra = (id: number): Promise<Orchestra> => request(OrchestraSchema, "POST", `${O(id)}/stop`, {});
/** Настройки оркестра (`UpdateOrchestraSchema`): автопилот и потолки. */
export const updateOrchestra = (id: number, body: UpdateOrchestra): Promise<Orchestra> =>
  request(OrchestraSchema, "PATCH", O(id), body);
/** Пересборка чата: `continue` — продолжить с правками, `fresh` — заново; ответ — деталь с новой сборкой. */
export const rebuildOrchestra = (id: number, body: RebuildOrchestraInput): Promise<OrchestraDetail> =>
  request(OrchestraDetailSchema, "POST", `${O(id)}/rebuild`, body);
export const launchOrchestraSwarm = (id: number): Promise<OrchestraDetail> =>
  request(OrchestraDetailSchema, "POST", `${O(id)}/swarm`, {});
/** Заново собрать итог чата в план задач. */
export const retryOrchestraResult = (id: number): Promise<OrchestraDetail> =>
  request(OrchestraDetailSchema, "POST", `${O(id)}/result`, {});

export const orchestrasKeys = {
  /** Список оркестров; без вида — префикс всех списков проекта (для сброса). */
  orchestras: (pid: number, kind?: OrchestraKind) =>
    (kind === undefined ? ["orchestras", pid] : ["orchestras", pid, kind]) as readonly unknown[],
  /** Деталь оркестра по сборке; префикс `["orchestra", id]` сбрасывает все сборки разом. */
  orchestra: (id: number, build?: number) => ["orchestra", id, build ?? "last"] as const,
};
