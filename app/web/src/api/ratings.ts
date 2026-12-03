import { AgentRatingSchema, RatingRowSchema, TaskRatingSchema } from "@sheberhana/shared";
import type { AgentRating, RatingRow, TaskRating } from "@sheberhana/shared";
import { T, enc, list, request } from "./client.ts";

// --- оценка агентов

/** Фильтры рейтинга; в строку запроса попадают только заданные. `days: 0` — за всё время. */
export interface RatingFilters {
  days?: number;
  role?: string;
  complexity?: "easy" | "normal" | "hard";
}
const ratingQuery = (f: RatingFilters): string => {
  const params: string[] = [];
  if (f.days !== undefined) params.push(`days=${f.days}`);
  if (f.role) params.push(`role=${enc(f.role)}`);
  if (f.complexity) params.push(`complexity=${f.complexity}`);
  return params.length ? `?${params.join("&")}` : "";
};
export const getRatings = (f: RatingFilters = {}): Promise<RatingRow[]> =>
  request(list(RatingRowSchema), "GET", `/api/ratings${ratingQuery(f)}`);
export const getAgentRating = (id: number, f: RatingFilters = {}): Promise<AgentRating> =>
  request(AgentRatingSchema, "GET", `/api/ratings/agents/${id}${ratingQuery(f)}`);
export const getTaskRating = (pid: number, id: string): Promise<TaskRating[]> =>
  request(list(TaskRatingSchema), "GET", `${T(pid, id)}/rating`);
export const rateTask = (pid: number, id: string, stars: number, text?: string): Promise<TaskRating> =>
  request(TaskRatingSchema, "POST", `${T(pid, id)}/rating`, text ? { stars, text } : { stars });

export const ratingsKeys = {
  /** Все ключи рейтинга начинаются с `ratings` — после оценки сбрасывается целиком. */
  ratings: (f: RatingFilters = {}) => ["ratings", f] as const,
  agentRating: (id: number) => ["ratings", "agent", id] as const,
  taskRating: (pid: number, id: string) => ["ratings", "task", pid, id] as const,
};
