import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { LookActResultSchema, LookAroundSchema, LookAroundSettingsSchema } from "@sheberhana/shared";
import type { Runner } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";
import { listStalls } from "../db/stall-journal.ts";
import { STALL_WINDOW_MS } from "../look-around/rules.ts";
import { recentStalls } from "./slow-log.ts";
import { actorOf } from "./users.ts";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { listProjects } from "../db/projects.ts";
import { createLookAround } from "../look-around/service.ts";
import type { LookDeps, LookAroundService } from "../look-around/service.ts";
import type { Candidate } from "../look-around/rules.ts";
import { runLead } from "../planning/lead-run.ts";

// «Осмотр» (look-around/*): GET /api/look-around — последние предложения из кэша (нет ни одного прохода или
// прошёл период — проход в фоне, ответ сразу); POST /api/look-around/run — осмотреть сейчас и дождаться;
// POST /api/look-around/act {id} — нажать кнопку предложения; POST /api/look-around/dismiss {id} — «Не сейчас»;
// PUT /api/look-around/settings — период и модель для «почему». Запись — только владельцу (токен, кука сайта):
// людям маршрутов нет (запрет по умолчанию в auth/permissions.ts), телефону и MCP — только чтение.

/** Метка службы launchd (scripts/launchd.ts): под ней launchd поднимает службу после выхода с ошибкой. */
const LAUNCHD_LABEL = "dev.sheberhana.service";
/** Код выхода «перезапустить»: KeepAlive SuccessfulExit=false поднимает службу после ненулевого кода. */
export const RESTART_EXIT_CODE = 75;
export const TICK_MS = 60_000;
const EXPLAIN_TIMEOUT_MS = 60_000;

const IdSchema = z.object({ id: z.string().min(1) }).strict();

/** Что мешает перезапуску (как busyReasons у `sheberhana restart` без --force). */
export function busyReasons(db: ApiContext["db"], runners: Runner[]): string[] {
  const out = runners.filter((r) => r.alive).map((r) => `исполнитель ${r.name}`);
  const rows = db
    .prepare(
      `SELECT t.id, t.status FROM tasks t JOIN projects p ON p.id = t.project_id
       WHERE p.archived = 0 AND (t.status IN ('work', 'review') OR (t.status = 'done' AND (t.merged IS NULL OR t.merged = '')))`,
    )
    .all() as { id: string; status: string }[];
  for (const r of rows) out.push(`${r.id} — ${r.status === "done" ? "done, не влита" : r.status}`);
  return out;
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, pool, mergeQueue, autoStart, board } = ctx;
  const underLaunchd = process.env.XPC_SERVICE_NAME === LAUNCHD_LABEL;
  const claude = ctx.engines.claude;
  const explain = claude
    ? async (c: Candidate): Promise<string | null> => {
        const pid = c.project_id > 0 ? c.project_id : listProjects(db).find((p) => !p.archived)?.id;
        if (pid === undefined) return null;
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sheberhana-look-"));
        try {
          const res = await runLead(
            { db, bus: ctx.bus, ...(ctx.logsDir !== undefined ? { logsDir: ctx.logsDir } : {}) },
            {
              project_id: pid,
              adapter: claude,
              engine: "claude",
              model: "haiku",
              agent: "lead",
              complexity: "easy",
              logLabel: "осмотр · почему",
              cwd: dir,
              readOnly: true,
              textOnly: true,
              prompt:
                "Перескажи владельцу фабрики ИИ-агентов одной-двумя короткими фразами по-русски, почему стоит сделать действие. " +
                "Сохрани все числа и имена задач, ничего не выдумывай, без вступлений.\n\n" +
                `Предложение: ${c.title}\nФакты: ${c.why}\nДействие: ${c.ask}`,
              maxTurns: 1,
              mainBranch: "main",
              allowedCommands: [],
              signal: AbortSignal.timeout(EXPLAIN_TIMEOUT_MS),
            },
          );
          return res.outcome === "ok" ? res.lastText : null;
        } finally {
          await fs.rm(dir, { recursive: true, force: true });
        }
      }
    : undefined;
  registerLookAround(app, {
    db,
    board,
    listRunners: () => pool.listAll(),
    waitTaskFree: (pid, id) => pool.waitTaskFree(pid, id),
    kickProject: (pid) => pool.kickProject(pid),
    mergeAll: (pid, id) => mergeQueue.mergeAll(pid, id),
    startTask: (pid, id) => autoStart.startTask(pid, id),
    resetFuse: (pid) => autoStart.resetFuse(pid),
    stalls: () => recentStalls(),
    stallCases: () => listStalls(db, STALL_WINDOW_MS, Date.now()),
    busy: () => busyReasons(db, pool.listAll()),
    restart: underLaunchd
      ? () => {
          console.warn("sheberhana: очередь свободна — перезапуск службы по «Осмотру»");
          void app.close().finally(() => process.exit(RESTART_EXIT_CODE));
        }
      : null,
    ...(explain ? { explain } : {}),
  });
}

export function registerLookAround(app: FastifyInstance, deps: LookDeps, opts: { tickMs?: number | null } = {}): LookAroundService {
  const look = createLookAround(deps);
  const requireOwner = (req: FastifyRequest): void => {
    if (actorOf(req, deps.db).kind !== "owner") throw new BoardError("forbidden", "«Осмотр» запускает и решает только владелец");
  };

  const tickMs = opts.tickMs === undefined ? TICK_MS : opts.tickMs;
  let closed = false;
  const beat = () => {
    if (closed) return;
    try {
      look.tick();
      if (look.due()) look.run("schedule").catch((e: unknown) => console.error(`осмотр: проход не удался — ${String(e)}`));
    } catch (e) {
      console.error(`осмотр: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const timer = tickMs === null ? null : setInterval(beat, tickMs);
  timer?.unref();
  app.addHook("onClose", async () => {
    closed = true;
    if (timer) clearInterval(timer);
    await look.idle();
  });

  app.get("/api/look-around", async () => {
    const v = look.view();
    if (v.last_run === null && !v.running && !closed) {
      void look.run("schedule").catch(() => {});
      return LookAroundSchema.parse({ ...v, running: true });
    }
    return v;
  });

  app.post("/api/look-around/run", async (req) => {
    requireOwner(req);
    return look.run("owner");
  });

  app.post("/api/look-around/act", async (req) => {
    requireOwner(req);
    const { id } = parseBody(IdSchema, req.body);
    const res = await look.act(id);
    setAuditMeta(req, { target: `look-around:${id}`, details: { ok: res.ok, text: res.text } });
    return LookActResultSchema.parse(res);
  });

  app.post("/api/look-around/dismiss", async (req) => {
    requireOwner(req);
    const { id } = parseBody(IdSchema, req.body);
    return look.dismiss(id);
  });

  app.put("/api/look-around/settings", async (req) => {
    requireOwner(req);
    return look.settings(parseBody(LookAroundSettingsSchema, req.body));
  });

  return look;
}
