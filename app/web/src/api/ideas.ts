import { IdeaSchema } from "@sheberhana/shared";
import type { Idea, IdeaStage } from "@sheberhana/shared";
import { enc, list, request } from "./client.ts";

// --- идеи

/**
 * Фильтры списка идей (`IdeaListQuerySchema`): один проект, этап, только ждущие владельца,
 * `archived` — только архивные (без него — только не архивные).
 */
export type IdeaFilters = { project?: number; stage?: IdeaStage; waiting?: boolean; archived?: boolean };

/** Идеи всех проектов (или одного): чат → оркестр → план → задачи одной строкой; ждущие владельца — первыми. */
export function listIdeas(q: IdeaFilters = {}): Promise<Idea[]> {
  const params = new URLSearchParams();
  if (q.project !== undefined) params.set("project", String(q.project));
  if (q.stage !== undefined) params.set("stage", q.stage);
  if (q.waiting) params.set("waiting", "1");
  if (q.archived) params.set("archived", "1");
  const s = params.toString();
  return request(list(IdeaSchema), "GET", `/api/ideas${s ? `?${s}` : ""}`);
}

/** Убрать идею в архив: из списка и «Ждёт меня»; данные остаются. 409 — по идее работает агент (причина в тексте). */
export function archiveIdea(key: string): Promise<Idea> {
  return request(IdeaSchema, "POST", `/api/ideas/${enc(key)}/archive`);
}

/** Вернуть идею из архива. */
export function unarchiveIdea(key: string): Promise<Idea> {
  return request(IdeaSchema, "POST", `/api/ideas/${enc(key)}/unarchive`);
}

export const ideasKeys = {
  /**
   * Все идеи; фильтры страница применяет сама. Под префиксом панели: события сервиса, которые
   * сбрасывают панель (чаты, планы, задачи), обновляют и список идей.
   */
  ideas: () => ["dashboard", "ideas"] as const,
  /** Архивные идеи — отдельный список под тем же префиксом. */
  archivedIdeas: () => ["dashboard", "ideas", "archived"] as const,
};
