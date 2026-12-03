import { PreviewSchema, PreviewStopResultSchema } from "@sheberhana/shared";
import type { Preview, PreviewStopResult } from "@sheberhana/shared";
import { T, request } from "./client.ts";

// --- предпросмотр задачи: dev-сервер ветки в рабочей копии задачи

const url = (pid: number, id: string) => `${T(pid, id)}/preview`;

/** Состояние предпросмотра; 404 — не запущен. Опрос раз в 20 с держит сервер живым. */
export const getPreview = (pid: number, id: string): Promise<Preview> =>
  request(PreviewSchema, "GET", url(pid, id));
export const startPreview = (pid: number, id: string): Promise<Preview> =>
  request(PreviewSchema, "POST", url(pid, id));
export const stopPreview = (pid: number, id: string): Promise<PreviewStopResult> =>
  request(PreviewStopResultSchema, "DELETE", url(pid, id));

export const previewKeys = {
  preview: (pid: number, id: string) => ["tasks", pid, id, "preview"] as const,
};
