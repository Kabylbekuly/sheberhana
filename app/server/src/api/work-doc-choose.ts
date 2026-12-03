import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { DocChooseRequestSchema } from "@sheberhana/shared";
import type { DocChooseResult } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import type { Planner } from "../planning/planner.ts";
import { chooseVariant } from "../workdoc/choose.ts";
import { getWorkDoc } from "../workdoc/store.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";
import { actorOf, actorWho } from "./users.ts";

// Выбор варианта ⌘K в рабочем документе: POST /api/projects/:pid/docs/:id/choose → 201 DocChooseResult.
// Право — member (USER_ROUTES, SPR-54-SERVER-WORK_DOC_API); автор связи и заметки — по сессии, не из тела.

export interface WorkDocChooseDeps {
  db: DatabaseSync;
  bus: EventBus;
  board: Pick<Board, "note">;
  planner?: Pick<Planner, "startQuickTask"> | undefined;
}

function num(raw: string, what: string): number {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `${what} ${raw.slice(0, 50)} не найден`);
  return id;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerWorkDocChoose(app, { db: ctx.db, bus: ctx.bus, board: ctx.board, planner: ctx.planner });
}

export function registerWorkDocChoose(app: FastifyInstance, deps: WorkDocChooseDeps): void {
  const { db, bus } = deps;

  type PI = { Params: { pid: string; id: string } };

  app.post<PI>("/api/projects/:pid/docs/:id/choose", async (req, reply): Promise<DocChooseResult> => {
    const projectId = num(req.params.pid, "Проект");
    if (!getProject(db, projectId)) throw new BoardError("not_found", `Проект ${req.params.pid.slice(0, 50)} не найден`);
    const docId = num(req.params.id, "Документ");
    getWorkDoc(db, projectId, docId);
    const body = parseBody(DocChooseRequestSchema, req.body);
    const actor = actorOf(req, db);
    const { link, anchor, reused } = await chooseVariant(deps, {
      projectId,
      docId,
      text: body.text,
      variant: body.variant,
      actor: { who: actorWho(actor), name: actor.name },
    });
    // повтор того же выбора (тот же абзац и вариант) — прежняя связь, 200 без новой записи
    if (!reused) bus.emit({ type: "kb.changed", project_id: projectId, page_id: docId });
    reply.code(reused ? 200 : 201);
    return { link, anchor };
  });
}
