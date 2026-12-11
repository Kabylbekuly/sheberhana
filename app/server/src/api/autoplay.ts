import type { FastifyInstance, FastifyRequest } from "fastify";
import { AutoplayStateSchema, AutoplayUpdateSchema } from "@sheberhana/shared";
import type { DatabaseSync } from "node:sqlite";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { closePlanQuestions } from "../kb/plan-questions.ts";
import { expireDue, getAutoplay, migrateLookUntils, setAutoplay } from "../autoplay/service.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";
import { actorOf } from "./users.ts";

// Автоплей проекта со сроком:
//  - GET /api/projects/:pid/autoplay — { enabled, until } (until — ISO UTC или null);
//  - PUT /api/projects/:pid/autoplay { enabled, until? } — until: ISO с Z/смещением или "evening"; срок строго в будущем.
// Меняет только владелец (токен, кука сайта) и MCP (его manage/ask проверяет mcp/http.ts); людям со своим входом,
// агентам и телефону — отказ (телефону PUT закрыт ещё в token.ts: нет в PHONE_WRITE_ALLOW). GET телефону открыт
// по общим правилам: это состояние проекта, не машинная настройка.
// Таймер раз в TICK_MS снимает истёкшие сроки (auto_start = false); createAutoStart.kick проверяет срок и сам.

export const TICK_MS = 60_000;

export interface AutoplayApiDeps {
  db: DatabaseSync;
  kickProject?: (projectId: number) => void;
  now?: () => Date;
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerAutoplay(app, { db: ctx.db, kickProject: (pid) => ctx.pool.kickProject(pid) });
}

export function registerAutoplay(app: FastifyInstance, deps: AutoplayApiDeps, opts: { tickMs?: number | null } = {}): void {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());

  const beat = (): void => {
    try {
      migrateLookUntils(db);
      expireDue(db, now());
      // заодно: вопросы к отклонённым и целиком влитым планам закрываются «по умолчанию»
      closePlanQuestions(db);
    } catch (e) {
      console.error(`автоплей: проход по срокам не удался: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  beat();
  const tickMs = opts.tickMs === undefined ? TICK_MS : opts.tickMs;
  const timer = tickMs === null ? null : setInterval(beat, tickMs);
  timer?.unref();
  app.addHook("onClose", async () => {
    if (timer) clearInterval(timer);
  });

  const projectId = (raw: string): number => {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return id;
  };
  const requireChanger = (req: FastifyRequest): void => {
    const kind = actorOf(req, db).kind;
    if (kind !== "owner" && kind !== "mcp") throw new BoardError("forbidden", "Автоплей меняет только владелец");
  };

  type P = { Params: { pid: string } };

  app.get<P>("/api/projects/:pid/autoplay", async (req) => AutoplayStateSchema.parse(getAutoplay(db, projectId(req.params.pid))));

  app.put<P>("/api/projects/:pid/autoplay", async (req) => {
    requireChanger(req);
    const pid = projectId(req.params.pid);
    const body = parseBody(AutoplayUpdateSchema, req.body);
    const state = setAutoplay(db, pid, body, now());
    setAuditMeta(req, { project_id: pid, target: `project:${pid}`, details: { autoplay: state } });
    // включили — взять очередь в работу сразу
    if (state.enabled) deps.kickProject?.(pid);
    return state;
  });
}
