import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  AnswerKbQuestionSchema,
  CreateKbPageSchema,
  CreateKbQuestionSchema,
  KB_OWNER,
  KbAcceptAllRequestSchema,
  KbDraftRequestSchema,
  KB_FILL_SECTIONS,
  KbFillRequestSchema,
  KbQuestionStatusSchema,
  UpdateKbPageSchema,
} from "@sheberhana/shared";
import type { KbPage, KbPageWithLinks, KbTreeItem, Plan } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { getPage, getProposal, getQuestion, getVersion, listQuestions, listVersions } from "../db/kb.ts";
import { getPlan } from "../db/plans.ts";
import { getProject } from "../db/projects.ts";
import { acceptAllProposals, acceptProposal, listPlanProposals, rejectProposal } from "../kb/proposals.ts";
import { answerQuestion, askQuestion } from "../kb/questions.ts";
import { pageLinks } from "../kb/links.ts";
import {
  createPage,
  kbTree,
  listTrash,
  restorePage,
  revertPage,
  searchPages,
  trashPage,
  updatePage,
} from "../kb/pages.ts";
import type { KbAuthor } from "../kb/pages.ts";
import { ensureStarterPages } from "../kb/starter.ts";
import type { Planner } from "../planning/planner.ts";
import { parseBody } from "./errors.ts";

export interface KbDeps {
  db: DatabaseSync;
  bus: EventBus;
  /** Для маршрута черновика (SPR-13-SERVER-ADD_KB_DRAFT). */
  planner?: Planner;
}

const OWNER: KbAuthor = { name: KB_OWNER, kind: "owner" };

function num(raw: string, what: string): number {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `${what} ${raw} не найден`);
  return id;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, bus, planner } = ctx;
  registerKb(app, { db, bus, ...(planner ? { planner } : {}) });
}

export function registerKb(app: FastifyInstance, deps: KbDeps): void {
  const { db, bus } = deps;

  function pid(raw: string): number {
    const id = num(raw, "Проект");
    if (!getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return id;
  }

  /** Страница проекта (в том числе из корзины). */
  function page(projectId: number, raw: string): KbPage {
    const found = getPage(db, num(raw, "Страница"));
    if (!found || found.project_id !== projectId) throw new BoardError("not_found", `Страница ${raw} не найдена`);
    return found;
  }

  function plan(projectId: number, raw: string): Plan {
    const found = getPlan(db, num(raw, "План"));
    if (!found || found.project_id !== projectId) throw new BoardError("not_found", `План ${raw} не найден`);
    return found;
  }

  const changed = (projectId: number, pageId: number | null) =>
    bus.emit({ type: "kb.changed", project_id: projectId, page_id: pageId });

  const item = ({ body: _body, ...rest }: KbPage): KbTreeItem => rest;

  type P = { Params: { pid: string } };
  type PI = { Params: { pid: string; id: string } };
  type PIV = { Params: { pid: string; id: string; v: string } };

  app.get<P>("/api/projects/:pid/kb", async (req) => kbTree(db, pid(req.params.pid)));

  app.get<P>("/api/projects/:pid/kb/trash", async (req) => listTrash(db, pid(req.params.pid)).map(item));

  app.get<P & { Querystring: { q?: string } }>("/api/projects/:pid/kb/search", async (req) =>
    searchPages(db, pid(req.params.pid), typeof req.query.q === "string" ? req.query.q : ""),
  );

  app.post<P>("/api/projects/:pid/kb/starter", async (req) => {
    const projectId = pid(req.params.pid);
    const created = ensureStarterPages(db, projectId, OWNER);
    if (created.length > 0) changed(projectId, null);
    return { created: created.map(item) };
  });

  app.post<P>("/api/projects/:pid/kb/pages", async (req, reply) => {
    const projectId = pid(req.params.pid);
    const body = parseBody(CreateKbPageSchema, req.body);
    const created = createPage(db, projectId, body, OWNER);
    changed(projectId, created.id);
    reply.code(201);
    return created;
  });

  app.get<PI>("/api/projects/:pid/kb/pages/:id", async (req): Promise<KbPageWithLinks> => {
    const projectId = pid(req.params.pid);
    const p = page(projectId, req.params.id);
    return { ...p, ...pageLinks(db, projectId, p.id) };
  });

  app.patch<PI>("/api/projects/:pid/kb/pages/:id", async (req) => {
    const projectId = pid(req.params.pid);
    const p = page(projectId, req.params.id);
    const body = parseBody(UpdateKbPageSchema, req.body);
    const updated = updatePage(db, projectId, p.id, body, OWNER);
    changed(projectId, p.id);
    return updated;
  });

  app.delete<PI>("/api/projects/:pid/kb/pages/:id", async (req) => {
    const projectId = pid(req.params.pid);
    const p = page(projectId, req.params.id);
    trashPage(db, projectId, p.id, OWNER);
    changed(projectId, p.id);
    return getPage(db, p.id)!;
  });

  app.post<PI>("/api/projects/:pid/kb/pages/:id/restore", async (req) => {
    const projectId = pid(req.params.pid);
    const p = page(projectId, req.params.id);
    const restored = restorePage(db, projectId, p.id, OWNER);
    changed(projectId, p.id);
    return restored;
  });

  app.get<PI>("/api/projects/:pid/kb/pages/:id/versions", async (req) =>
    listVersions(db, page(pid(req.params.pid), req.params.id).id),
  );

  app.get<PIV>("/api/projects/:pid/kb/pages/:id/versions/:v", async (req) => {
    const p = page(pid(req.params.pid), req.params.id);
    const v = getVersion(db, p.id, num(req.params.v, "Версия"));
    if (!v) throw new BoardError("not_found", `Версия ${req.params.v} страницы ${p.id} не найдена`);
    return v;
  });

  app.post<PIV>("/api/projects/:pid/kb/pages/:id/versions/:v/revert", async (req) => {
    const projectId = pid(req.params.pid);
    const p = page(projectId, req.params.id);
    const reverted = revertPage(db, projectId, p.id, num(req.params.v, "Версия"), OWNER);
    changed(projectId, p.id);
    return reverted;
  });

  app.get<P & { Querystring: { status?: string } }>("/api/projects/:pid/kb/questions", async (req) => {
    const projectId = pid(req.params.pid);
    const raw = req.query.status;
    if (raw === undefined) return listQuestions(db, projectId);
    const status = KbQuestionStatusSchema.safeParse(raw);
    if (!status.success) throw new BoardError("bad_request", "status: нужен open или answered");
    return listQuestions(db, projectId, status.data);
  });

  app.post<P>("/api/projects/:pid/kb/questions", async (req, reply) => {
    const projectId = pid(req.params.pid);
    const body = parseBody(CreateKbQuestionSchema, req.body);
    const q = askQuestion(db, projectId, body, KB_OWNER);
    changed(projectId, null);
    reply.code(201);
    return q;
  });

  app.post<PI>("/api/projects/:pid/kb/questions/:id/answer", async (req) => {
    const projectId = pid(req.params.pid);
    const found = getQuestion(db, num(req.params.id, "Вопрос"));
    if (!found || found.project_id !== projectId) throw new BoardError("not_found", `Вопрос ${req.params.id} не найден`);
    const body = parseBody(AnswerKbQuestionSchema, req.body);
    const q = answerQuestion(db, projectId, found.id, body.answer, OWNER);
    changed(projectId, null);
    return q;
  });

  app.post<P>("/api/projects/:pid/kb/draft", async (req, reply) => {
    const projectId = pid(req.params.pid);
    const body = parseBody(KbDraftRequestSchema, req.body);
    if (!deps.planner) throw new BoardError("conflict", "планирование не настроено: не задана папка планов");
    const created = await deps.planner.startKbDraft(projectId, body);
    reply.code(201);
    return created;
  });

  app.post<P>("/api/projects/:pid/kb/fill", async (req, reply) => {
    const projectId = pid(req.params.pid);
    const body = parseBody(KbFillRequestSchema, req.body);
    if (!deps.planner) throw new BoardError("conflict", "планирование не настроено: не задана папка планов");
    const created = await deps.planner.startKbFill(projectId, body);
    reply.code(201);
    return created;
  });

  // ?sections=architecture,api (нет — все разделы) & model= & engine=
  app.get<P & { Querystring: { sections?: string; model?: string; engine?: string } }>(
    "/api/projects/:pid/kb/fill/estimate",
    async (req) => {
      const projectId = pid(req.params.pid);
      if (!deps.planner) throw new BoardError("conflict", "планирование не настроено: не задана папка планов");
      const raw = typeof req.query.sections === "string" ? req.query.sections.trim() : "";
      const keys = raw === "" ? KB_FILL_SECTIONS.map((s) => s.key) : raw.split(",").map((s) => s.trim());
      const parsed = KbFillRequestSchema.shape.sections.safeParse(keys);
      if (!parsed.success) {
        throw new BoardError("bad_request", `sections: нужны разные разделы из ${KB_FILL_SECTIONS.map((s) => s.key).join(", ")}`);
      }
      const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
      return deps.planner.estimateKbFill(projectId, {
        sections: parsed.data.length,
        engine: str(req.query.engine),
        model: str(req.query.model),
      });
    },
  );

  app.post<P>("/api/projects/:pid/kb/proposals/accept-all", async (req) => {
    const projectId = pid(req.params.pid);
    const body = parseBody(KbAcceptAllRequestSchema, req.body);
    const found = plan(projectId, String(body.plan_id));
    const result = acceptAllProposals(db, projectId, found.id);
    if (result.accepted.length > 0) {
      changed(projectId, null);
      const p = getPlan(db, found.id);
      if (p) bus.emit({ type: "plan.changed", project_id: projectId, plan: p });
    }
    return result;
  });

  app.get<PI>("/api/projects/:pid/plans/:id/kb", async (req) =>
    listPlanProposals(db, plan(pid(req.params.pid), req.params.id).id),
  );

  function decide(kind: "accept" | "reject") {
    return async (req: { params: { pid: string; id: string } }) => {
      const projectId = pid(req.params.pid);
      const found = getProposal(db, num(req.params.id, "Предложение"));
      if (!found || found.project_id !== projectId) {
        throw new BoardError("not_found", `Предложение ${req.params.id} не найдено`);
      }
      const result = kind === "accept" ? acceptProposal(db, projectId, found.id) : rejectProposal(db, projectId, found.id);
      changed(projectId, result.page?.id ?? null);
      const p = getPlan(db, found.plan_id);
      if (p) bus.emit({ type: "plan.changed", project_id: projectId, plan: p });
      return result;
    };
  }

  app.post<PI>("/api/projects/:pid/kb/proposals/:id/accept", decide("accept"));
  app.post<PI>("/api/projects/:pid/kb/proposals/:id/reject", decide("reject"));
}
