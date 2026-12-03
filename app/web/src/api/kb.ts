import {
  KbAcceptAllResultSchema,
  KbFillEstimateSchema,
  KbLinksSchema,
  KbPageSchema,
  KbPageWithLinksSchema,
  KbProposalDecisionSchema,
  KbProposalViewSchema,
  KbQuestionSchema,
  KbSearchResultSchema,
  KbTreeItemSchema,
  KbTreeSchema,
  KbVersionListItemSchema,
  KbVersionSchema,
  PlanSchema,
  ProjectGraphFullSchema,
} from "@sheberhana/shared";
import type {
  AnswerKbQuestion,
  CreateKbPage,
  CreateKbQuestion,
  GraphHubKind,
  GraphNodeKind,
  KbAcceptAllResult,
  KbDraftRequest,
  KbFillEstimate,
  KbFillRequest,
  KbLinks,
  KbPage,
  KbPageWithLinks,
  KbProposalDecision,
  KbProposalView,
  KbQuestion,
  KbQuestionStatus,
  KbSearchResult,
  KbTree,
  KbTreeItem,
  KbVersion,
  KbVersionListItem,
  Plan,
  ProjectGraphFull,
  UpdateKbPage,
} from "@sheberhana/shared";
import { P, PL, T, enc, list, request } from "./client.ts";
import type { Parser } from "./client.ts";

// --- база знаний

const KB = (pid: number) => `${P(pid)}/kb`;
/** Страница со ссылками; ответ без `links`/`backlinks` (старый сервис) читается как «ссылок нет». */
const KbPageWithLinksParser: Parser<KbPageWithLinks> = {
  parse: (data) =>
    KbPageWithLinksSchema.parse(
      typeof data === "object" && data !== null ? { links: [], backlinks: [], ...data } : data,
    ),
};
const KBP = (pid: number, id: number) => `${KB(pid)}/pages/${id}`;

export const getKbTree = (pid: number): Promise<KbTree> => request(KbTreeSchema, "GET", KB(pid));
export const getKbTrash = (pid: number): Promise<KbTreeItem[]> =>
  request(list(KbTreeItemSchema), "GET", `${KB(pid)}/trash`);
export const searchKb = (pid: number, q: string): Promise<KbSearchResult[]> =>
  request(list(KbSearchResultSchema), "GET", `${KB(pid)}/search?q=${enc(q)}`);
export const createKbStarter = (pid: number): Promise<KbPage[]> =>
  request(list(KbPageSchema), "POST", `${KB(pid)}/starter`, {});
export const createKbPage = (pid: number, body: CreateKbPage): Promise<KbPage> =>
  request(KbPageSchema, "POST", `${KB(pid)}/pages`, body);
export const getKbPage = (pid: number, id: number): Promise<KbPageWithLinks> =>
  request(KbPageWithLinksParser, "GET", KBP(pid, id));
export const getTaskLinks = (pid: number, id: string): Promise<KbLinks> =>
  request(KbLinksSchema, "GET", `${T(pid, id)}/links`);
export const updateKbPage = (pid: number, id: number, body: UpdateKbPage): Promise<KbPage> =>
  request(KbPageSchema, "PATCH", KBP(pid, id), body);
export const deleteKbPage = (pid: number, id: number): Promise<KbPage> =>
  request(KbPageSchema, "DELETE", KBP(pid, id));
export const restoreKbPage = (pid: number, id: number): Promise<KbPage> =>
  request(KbPageSchema, "POST", `${KBP(pid, id)}/restore`, {});
export const listKbVersions = (pid: number, id: number): Promise<KbVersionListItem[]> =>
  request(list(KbVersionListItemSchema), "GET", `${KBP(pid, id)}/versions`);
export const getKbVersion = (pid: number, id: number, v: number): Promise<KbVersion> =>
  request(KbVersionSchema, "GET", `${KBP(pid, id)}/versions/${v}`);
export const revertKbPage = (pid: number, id: number, v: number): Promise<KbPage> =>
  request(KbPageSchema, "POST", `${KBP(pid, id)}/versions/${v}/revert`, {});
export const listKbQuestions = (pid: number, status?: KbQuestionStatus): Promise<KbQuestion[]> =>
  request(list(KbQuestionSchema), "GET", `${KB(pid)}/questions${status === undefined ? "" : `?status=${status}`}`);
export const createKbQuestion = (pid: number, body: CreateKbQuestion): Promise<KbQuestion> =>
  request(KbQuestionSchema, "POST", `${KB(pid)}/questions`, body);
export const answerKbQuestion = (pid: number, id: number, body: AnswerKbQuestion): Promise<KbQuestion> =>
  request(KbQuestionSchema, "POST", `${KB(pid)}/questions/${id}/answer`, body);
export const listPlanKbProposals = (pid: number, planId: number): Promise<KbProposalView[]> =>
  request(list(KbProposalViewSchema), "GET", `${PL(pid, planId)}/kb`);
export const acceptKbProposal = (pid: number, id: number): Promise<KbProposalDecision> =>
  request(KbProposalDecisionSchema, "POST", `${KB(pid)}/proposals/${id}/accept`, {});
export const rejectKbProposal = (pid: number, id: number): Promise<KbProposalDecision> =>
  request(KbProposalDecisionSchema, "POST", `${KB(pid)}/proposals/${id}/reject`, {});
/**
 * Параметры графа проекта: `kinds` — какие базовые виды узлов (без поля — все), `orphans` — отдавать и узлы без связей,
 * `hubs` — какие узлы-хабы добавить (идеи, планы, вехи, каталоги, спринты, области), `deps` — рёбра зависимостей задач.
 */
export interface GraphParams {
  kinds?: GraphNodeKind[];
  orphans?: boolean;
  hubs?: GraphHubKind[];
  deps?: boolean;
}
/** Граф проекта; с `hubs` и `deps` в ответе есть узлы-хабы и рёбра связей из базы. */
export function getGraph(pid: number, params: GraphParams = {}): Promise<ProjectGraphFull> {
  const q: string[] = [];
  if (params.kinds !== undefined) q.push(`kinds=${params.kinds.join(",")}`);
  if (params.orphans) q.push("orphans=1");
  if (params.hubs !== undefined && params.hubs.length > 0) q.push(`hubs=${params.hubs.join(",")}`);
  if (params.deps) q.push("deps=1");
  return request(ProjectGraphFullSchema, "GET", `${P(pid)}/graph${q.length ? `?${q.join("&")}` : ""}`);
}
/** «Наполнить базу»: роли пишут выбранные разделы по репозиторию; ответ — план вида kb_fill. */
export const fillKb = (pid: number, body: KbFillRequest): Promise<Plan> =>
  request(PlanSchema, "POST", `${KB(pid)}/fill`, body);
/** Оценка цены «Наполнить базу» до запуска. */
export const estimateKbFill = (
  pid: number,
  o: { sections: readonly string[]; engine?: string; model?: string },
): Promise<KbFillEstimate> => {
  const q = [`sections=${o.sections.map(enc).join(",")}`];
  if (o.engine) q.push(`engine=${enc(o.engine)}`);
  if (o.model) q.push(`model=${enc(o.model)}`);
  return request(KbFillEstimateSchema, "GET", `${KB(pid)}/fill/estimate?${q.join("&")}`);
};
/** «Принять всё» по плану: принять все его предложения страниц. */
export const acceptAllKbProposals = (pid: number, planId: number): Promise<KbAcceptAllResult> =>
  request(KbAcceptAllResultSchema, "POST", `${KB(pid)}/proposals/accept-all`, { plan_id: planId });
export const draftKb = (pid: number, body: KbDraftRequest): Promise<Plan> =>
  request(PlanSchema, "POST", `${KB(pid)}/draft`, body);

export const kbKeys = {
  planKb: (pid: number, planId: number) => ["plans", pid, planId, "kb"] as const,
  kb: (pid: number) => ["kb", pid] as const,
  kbTree: (pid: number) => ["kb", pid, "tree"] as const,
  kbTrash: (pid: number) => ["kb", pid, "trash"] as const,
  kbPage: (pid: number, id: number) => ["kb", pid, "page", id] as const,
  kbVersions: (pid: number, id: number) => ["kb", pid, "page", id, "versions"] as const,
  kbVersion: (pid: number, id: number, v: number) => ["kb", pid, "page", id, "versions", v] as const,
  taskLinks: (pid: number, id: string) => ["tasks", pid, id, "links"] as const,
  kbSearch: (pid: number, q: string) => ["kb", pid, "search", q] as const,
  kbQuestions: (pid: number) => ["kb", pid, "questions"] as const,
  /** Граф проекта — под префиксом `kb`: события базы знаний сбрасывают и его. */
  graph: (pid: number, params: GraphParams = {}) => ["kb", pid, "graph", params] as const,
};
