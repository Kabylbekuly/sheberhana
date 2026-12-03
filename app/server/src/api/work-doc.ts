import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { CreateWorkDocSchema, SaveWorkDocSchema } from "@sheberhana/shared";
import type { Actor, DocEntry, DocMargin, KbPage, WorkDoc, WorkDocListItem } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { projectRole } from "../auth/permissions.ts";
import { BoardError } from "../core/errors.ts";
import { getPage } from "../db/kb.ts";
import { getProject } from "../db/projects.ts";
import { withTx } from "../db/tx.ts";
import { trashPage } from "../kb/pages.ts";
import type { KbAuthor } from "../kb/pages.ts";
import { listDocEntries } from "../workdoc/entries.ts";
import { docMargin, failQueuedPageLinks } from "../workdoc/links.ts";
import { createWorkDoc, ensureInbox, getWorkDoc, listWorkDocs, saveWorkDoc } from "../workdoc/store.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";
import { actorOf, actorWho } from "./users.ts";

/** Текст ошибки связи, чей документ ушёл в корзину до запуска плана. */
export const DOC_TRASHED_ERROR = "документ в корзине";

export interface WorkDocDeps {
  db: DatabaseSync;
  bus: EventBus;
}

function num(raw: string, what: string): number {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `${what} ${raw.slice(0, 50)} не найден`);
  return id;
}

/** Подпись правки документа. kind в kb — человек/агент; конкретный человек — в author (actorWho); отдельный вид user — будущая задача. */
export function docAuthor(actor: Actor): KbAuthor {
  return { name: actorWho(actor), kind: actor.kind === "agent" || actor.kind === "mcp" ? "agent" : "owner" };
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerWorkDoc(app, { db: ctx.db, bus: ctx.bus });
}

export function registerWorkDoc(app: FastifyInstance, deps: WorkDocDeps): void {
  const { db, bus } = deps;

  function pid(raw: string): number {
    const id = num(raw, "Проект");
    if (!getProject(db, id)) throw new BoardError("not_found", `Проект ${raw.slice(0, 50)} не найден`);
    return id;
  }

  const changed = (projectId: number, pageId: number) =>
    bus.emit({ type: "kb.changed", project_id: projectId, page_id: pageId });

  const authorOf = (req: FastifyRequest): KbAuthor => docAuthor(actorOf(req, db));

  /** Может ли тот, кто действует, писать в документы проекта: владелец sheberhana или участник с ролью member/owner. */
  function canWrite(req: FastifyRequest, projectId: number): boolean {
    const actor = actorOf(req, db);
    if (actor.kind === "owner") return true;
    if (actor.kind !== "user" || actor.user_id === undefined) return false;
    const role = projectRole(db, actor.user_id, projectId);
    return role === "member" || role === "owner";
  }

  type P = { Params: { pid: string } };
  type PI = { Params: { pid: string; id: string } };

  app.get<P>("/api/projects/:pid/docs", async (req): Promise<WorkDocListItem[]> => {
    const projectId = pid(req.params.pid);
    // «Входящие» создаёт только тот, кто может писать; наблюдатель и телефон читают без записи.
    if (canWrite(req, projectId)) {
      const inbox = ensureInbox(db, projectId);
      if (inbox) changed(projectId, inbox.id);
    }
    return listWorkDocs(db, projectId);
  });

  // Статический сегмент `entries` Fastify ставит выше `:id`: GET …/docs/<число> по-прежнему отдаёт документ.
  app.get<P>("/api/projects/:pid/docs/entries", async (req): Promise<DocEntry[]> => {
    const projectId = pid(req.params.pid);
    if (canWrite(req, projectId)) {
      const inbox = ensureInbox(db, projectId);
      if (inbox) changed(projectId, inbox.id);
    }
    return listDocEntries(db, projectId);
  });

  app.post<P>("/api/projects/:pid/docs", async (req, reply): Promise<WorkDoc> => {
    const projectId = pid(req.params.pid);
    const body = parseBody(CreateWorkDocSchema, req.body);
    const created = createWorkDoc(db, projectId, body.title, authorOf(req));
    changed(projectId, created.id);
    reply.code(201);
    return created;
  });

  app.get<PI>("/api/projects/:pid/docs/:id", async (req): Promise<WorkDoc> => {
    const projectId = pid(req.params.pid);
    return getWorkDoc(db, projectId, num(req.params.id, "Документ"));
  });

  app.put<PI>("/api/projects/:pid/docs/:id", async (req): Promise<WorkDoc> => {
    const projectId = pid(req.params.pid);
    const id = num(req.params.id, "Документ");
    getWorkDoc(db, projectId, id);
    const body = parseBody(SaveWorkDocSchema, req.body);
    const saved = saveWorkDoc(db, projectId, id, body, authorOf(req));
    changed(projectId, saved.id);
    return saved;
  });

  /** Документ в корзину БЗ (с потомками, как страница); их связи `queued` → `failed`, чтобы очередь не запускала план. */
  app.delete<PI>("/api/projects/:pid/docs/:id", async (req): Promise<KbPage> => {
    const projectId = pid(req.params.pid);
    const id = num(req.params.id, "Документ");
    const author = authorOf(req);
    withTx(db, () => {
      getWorkDoc(db, projectId, id);
      for (const page of trashPage(db, projectId, id, author)) {
        failQueuedPageLinks(db, projectId, page.id, DOC_TRASHED_ERROR);
      }
    });
    changed(projectId, id);
    return getPage(db, id)!;
  });

  app.get<PI>("/api/projects/:pid/docs/:id/margin", async (req): Promise<DocMargin> => {
    const projectId = pid(req.params.pid);
    const id = num(req.params.id, "Документ");
    getWorkDoc(db, projectId, id);
    return docMargin(db, projectId, id);
  });
}
