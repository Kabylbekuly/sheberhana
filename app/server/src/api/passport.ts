import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import {
  PassportAcceptSchema,
  PassportDraftRequestSchema,
  PassportDraftSchema,
  PassportSchema,
  connectionAllowed,
  engineProvider,
} from "@sheberhana/shared";
import type { Project } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { getModelByKey, listActiveAgents } from "../db/agents.ts";
import { getProject, updateProject } from "../db/projects.ts";
import { getRoleByKey } from "../db/roles.ts";
import { getProjectRouting, getRouting } from "../db/routing.ts";
import { runLead } from "../planning/lead-run.ts";
import {
  buildPassport,
  deletePassportDraft,
  draftPatch,
  getPassportDraft,
  parseDraftReply,
  passportDraftPrompt,
  repoMaterial,
  savePassportDraft,
} from "../projects/passport.ts";
import { chooseModel } from "../routing/choose.ts";
import type { ModelChoice } from "../routing/choose.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

// Паспорт проекта: сводка, черновик от модели (роль cto), принятие выбранных полей.

/** Роль, от лица которой модель читает репозиторий. */
export const PASSPORT_ROLE = "cto";
const MAX_TURNS = 8;

function projectOf(db: DatabaseSync, raw: string): Project {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  const p = Number.isSafeInteger(id) ? getProject(db, id) : undefined;
  if (!p) throw new BoardError("not_found", `Проект ${raw} не найден`);
  return p;
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, bus, engines } = ctx;
  const running = new Map<number, AbortController>();

  /** Движок и модель: из запроса; иначе агент роли cto; иначе общий выбор как у планирования. */
  function pickModel(pid: number, data: { engine?: string | undefined; model?: string | undefined }): ModelChoice & { agent: string; agent_id?: number } {
    const role = getRoleByKey(db, PASSPORT_ROLE);
    const agent =
      data.engine === undefined && data.model === undefined && role
        ? listActiveAgents(db).filter((a) => a.role_id === role.id).sort((a, b) => a.id - b.id)[0]
        : undefined;
    if (agent) {
      return {
        engine: agent.engine,
        ...(agent.model ? { model: agent.model } : {}),
        source: "agent",
        reason: `агент ${agent.name} роли ${PASSPORT_ROLE}`,
        agent: agent.name,
        agent_id: agent.id,
      };
    }
    const engine = data.engine ?? (Object.hasOwn(engines, "claude") ? "claude" : Object.keys(engines)[0]);
    if (engine === undefined) throw new BoardError("bad_request", "В сервисе нет ни одного движка");
    if (!Object.hasOwn(engines, engine)) throw new BoardError("bad_request", `Движка ${engine} нет в сервисе`);
    if (data.model !== undefined) {
      const m = getModelByKey(db, engineProvider(engine), data.model);
      if (!m) throw new BoardError("bad_request", `Модели ${data.model} для движка ${engine} нет в каталоге`);
      const deny = connectionAllowed(m.connection, engine, data.model);
      if (deny) throw new BoardError("bad_request", deny);
    }
    const task: { engine: string; model?: string } = { engine };
    if (data.model !== undefined) task.model = data.model;
    const choice = chooseModel({
      task,
      runnerEngine: engine,
      base: "hard",
      level: "hard",
      project: getProjectRouting(db, pid).rules,
      global: getRouting(db).rules,
    });
    return { ...choice, agent: PASSPORT_ROLE };
  }

  app.get<{ Params: { pid: string } }>("/api/projects/:pid/passport", async (req) => {
    return PassportSchema.parse(await buildPassport(db, projectOf(db, req.params.pid)));
  });

  app.post<{ Params: { pid: string } }>("/api/projects/:pid/passport/draft", async (req) => {
    const project = projectOf(db, req.params.pid);
    const data = parseBody(PassportDraftRequestSchema, req.body ?? {});
    if (running.has(project.id)) throw new BoardError("conflict", "Черновик паспорта уже составляется");
    const choice = pickModel(project.id, data);
    const ctrl = new AbortController();
    running.set(project.id, ctrl);
    try {
      const material = await repoMaterial(project);
      const instruction = getRoleByKey(db, PASSPORT_ROLE)?.instruction ?? "";
      const out = await runLead(
        { db, bus, ...(ctx.logsDir !== undefined ? { logsDir: ctx.logsDir } : {}) },
        {
          project_id: project.id,
          adapter: engines[choice.engine]!,
          engine: choice.engine,
          ...(choice.model ? { model: choice.model } : {}),
          agent: choice.agent,
          ...(choice.agent_id !== undefined ? { agent_id: choice.agent_id } : {}),
          model_source: choice.source,
          model_reason: choice.reason,
          logLabel: "паспорт проекта",
          cwd: project.path,
          prompt: passportDraftPrompt({ project, material, instruction }),
          maxTurns: MAX_TURNS,
          mainBranch: project.main_branch,
          allowedCommands: [],
          signal: ctrl.signal,
        },
      );
      if (out.outcome !== "ok") {
        throw new BoardError("bad_request", `Модель не составила черновик: ${out.endError || `запуск ${out.outcome}`}`);
      }
      const body = parseDraftReply(out.lastText);
      if (!body) throw new BoardError("bad_request", "Модель ответила не в том виде: нет ни одного поля паспорта с «почему»");
      return PassportDraftSchema.parse(
        savePassportDraft(db, project.id, { engine: out.run.engine, model: out.run.model ?? null, run_id: out.run.id }, body),
      );
    } finally {
      running.delete(project.id);
    }
  });

  app.get<{ Params: { pid: string } }>("/api/projects/:pid/passport/draft", async (req) => {
    const project = projectOf(db, req.params.pid);
    const draft = getPassportDraft(db, project.id);
    if (!draft) throw new BoardError("not_found", "Черновика паспорта нет");
    return draft;
  });

  // применить выбранные поля; черновик на этом решён и удаляется (остальные поля — новым запуском)
  app.post<{ Params: { pid: string } }>("/api/projects/:pid/passport/draft/accept", async (req) => {
    const project = projectOf(db, req.params.pid);
    const { fields } = parseBody(PassportAcceptSchema, req.body);
    const draft = getPassportDraft(db, project.id);
    if (!draft) throw new BoardError("not_found", "Черновика паспорта нет");
    const missing = fields.filter((f) => draft[f] === undefined);
    if (missing.length > 0) throw new BoardError("bad_request", `В черновике нет полей: ${missing.join(", ")}`);
    updateProject(db, project.id, draftPatch(draft, fields));
    deletePassportDraft(db, project.id);
    return PassportSchema.parse(await buildPassport(db, projectOf(db, req.params.pid)));
  });

  app.delete<{ Params: { pid: string } }>("/api/projects/:pid/passport/draft", async (req, reply) => {
    const project = projectOf(db, req.params.pid);
    if (!deletePassportDraft(db, project.id)) throw new BoardError("not_found", "Черновика паспорта нет");
    return reply.code(204).send();
  });
}
