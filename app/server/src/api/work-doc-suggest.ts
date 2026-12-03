import type { FastifyInstance } from "fastify";
import { DocSuggestRequestSchema } from "@sheberhana/shared";
import type { DocSuggestResult } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import { getWorkDoc } from "../workdoc/store.ts";
import { suggestVariants } from "../workdoc/suggest.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";
import { actorOf, actorWho } from "./users.ts";

// ⌘K в рабочем документе (SPR-54-SERVER-WORK_DOC_SUGGEST): POST /api/projects/:pid/docs/:id/suggest → 1–3 варианта техлида.
// Право — member (USER_ROUTES в auth/permissions.ts); с телефона запись закрыта денилистом token.ts.

function num(raw: string, what: string): number {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `${what} ${raw.slice(0, 50)} не найден`);
  return id;
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, bus, engines, plansDir, logsDir } = ctx;

  app.post<{ Params: { pid: string; id: string } }>("/api/projects/:pid/docs/:id/suggest", async (req): Promise<DocSuggestResult> => {
    const projectId = num(req.params.pid, "Проект");
    if (!getProject(db, projectId)) throw new BoardError("not_found", `Проект ${req.params.pid.slice(0, 50)} не найден`);
    const docId = num(req.params.id, "Документ");
    getWorkDoc(db, projectId, docId);
    const body = parseBody(DocSuggestRequestSchema, req.body);
    // кто спрашивает — по сессии, не из тела: лимит одновременных запросов на человека
    const who = actorWho(actorOf(req, db));
    return suggestVariants({ db, bus, engines, plansDir, logsDir }, { projectId, docId, text: body.text, before: body.before, who });
  });
}
