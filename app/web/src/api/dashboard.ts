import { AttentionListSchema, DashboardSchema, FeedPageSchema, HomeSchema, ProjectSummarySchema } from "@sheberhana/shared";
import type { AttentionList, Dashboard, FeedKind, FeedPage, Home, ProjectSummary } from "@sheberhana/shared";
import { P, enc, request } from "./client.ts";

// --- панель по всем проектам

/** Фильтры ленты решений; в строку запроса попадают только заданные. */
export interface FeedFilters {
  project?: number;
  agent?: string;
  kind?: FeedKind[];
  limit?: number;
  before?: string;
  /** Без служебных событий (заметки, продолжения, конец запуска) — `important=1`. */
  important?: boolean;
}

export const getDashboard = (): Promise<Dashboard> => request(DashboardSchema, "GET", "/api/dashboard");
/** Главная: сегодня против вчера, 14 суток, живые исполнители, топ агентов, расход. */
export const getHome = (project?: number): Promise<Home> =>
  request(HomeSchema, "GET", `/api/dashboard/home${project === undefined ? "" : `?project=${project}`}`);
export function getDashboardFeed(q: FeedFilters): Promise<FeedPage> {
  const params: string[] = [];
  if (q.project !== undefined) params.push(`project=${q.project}`);
  if (q.agent !== undefined) params.push(`agent=${enc(q.agent)}`);
  if (q.kind !== undefined && q.kind.length) params.push(`kind=${q.kind.join(",")}`);
  if (q.limit !== undefined) params.push(`limit=${q.limit}`);
  if (q.before !== undefined) params.push(`before=${enc(q.before)}`);
  if (q.important) params.push("important=1");
  return request(FeedPageSchema, "GET", `/api/dashboard/feed${params.length ? `?${params.join("&")}` : ""}`);
}
/** Сводка проекта: что ждёт меня, идёт ли работа, куда движемся, сколько стоит. */
export const getProjectSummary = (pid: number): Promise<ProjectSummary> =>
  request(ProjectSummarySchema, "GET", `${P(pid)}/summary`);
export const getAttention = (project?: number): Promise<AttentionList> =>
  request(AttentionListSchema, "GET", `/api/dashboard/attention${project === undefined ? "" : `?project=${project}`}`);

export const dashboardKeys = {
  dashboard: () => ["dashboard"] as const,
  dashboardFeed: (filters: FeedFilters) => ["dashboard", "feed", filters] as const,
  attention: () => ["dashboard", "attention"] as const,
  /** Под префиксом `dashboard`: сбрасывается теми же событиями, что и панель. */
  home: (project?: number) => ["dashboard", "home", project ?? null] as const,
  /** Сводка проекта — под префиксом `dashboard`: обновляется теми же событиями, что и панель. */
  projectSummary: (pid: number) => ["dashboard", "summary", pid] as const,
};
