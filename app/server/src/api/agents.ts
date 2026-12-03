import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  AGENT_PRESETS,
  AgentNameSchema,
  AgentSchema,
  CreateAgentSchema,
  MODEL_TIER_CANDIDATES,
  UpdateAgentSchema,
  engineProvider,
} from "@sheberhana/shared";
import type { Agent, AgentPreset, AgentRole, CreateAgent, Model, Role } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import {
  defaultAgentName,
  getAgent,
  getAgentByName,
  getModel,
  getModelByKey,
  agentBusy,
  insertAgent,
  listActiveAgents,
  listAgents,
  listArchivedAgents,
  setAgentArchived,
  updateAgent,
} from "../db/agents.ts";
import { nowSecond } from "../core/time.ts";
import { getRole } from "../db/roles.ts";
import { withTx } from "../db/tx.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { parseBody } from "./errors.ts";

/** Пачка агентов одной роли: по агенту на каждую модель каталога (id из таблицы models). */
export const BatchAgentsSchema = z
  .object({
    role_id: z.number().int().positive(),
    models: z.array(z.number().int().positive()).min(1).max(50),
    instruction: z.string().max(4000).optional(),
    budget_usd: z.number().positive().optional(),
  })
  .strict();

function modelEngine(model: Model): string {
  return model.engine || engineProvider(model.provider);
}

function archivedName(name: string): BoardError {
  return new BoardError("conflict", `Имя ${name} занято агентом в архиве: верните его из архива, иначе история смешается`);
}

function agentId(raw: string): number {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `Агент ${raw} не найден`);
  return id;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerAgents(app, { db: ctx.db, engines: ctx.engines });
}

export function registerAgents(
  app: FastifyInstance,
  opts: { db: DatabaseSync; engines: Record<string, EngineAdapter> },
): void {
  const { db, engines } = opts;

  function checkEngineModel(engine: string, model: string | null | undefined): void {
    if (!Object.hasOwn(engines, engine)) throw new BoardError("bad_request", `нет движка ${engine}`);
    if (model !== undefined && model !== null && !getModelByKey(db, engineProvider(engine), model)) {
      throw new BoardError("bad_request", `модели ${model} нет в каталоге для движка ${engine}`);
    }
  }

  function roleOf(roleId: number): Role {
    const role = getRole(db, roleId);
    if (!role) throw new BoardError("bad_request", `роли ${roleId} нет`);
    return role;
  }

  function checkRights(role: Role, explicit: AgentRole | undefined): AgentRole {
    if (explicit !== undefined && explicit !== role.rights) {
      throw new BoardError(
        "bad_request",
        `у роли «${role.title}» права ${role.rights}, а передано ${explicit}: уберите role или выберите другую роль`,
      );
    }
    return role.rights;
  }

  function nameFor(role: Role, model: Model): string {
    const name = defaultAgentName(role.key, model);
    if (!AgentNameSchema.safeParse(name).success) {
      throw new BoardError("bad_request", `имя по умолчанию ${name} не подходит: задайте имя агента`);
    }
    return name;
  }

  /** Данные для вставки: с ролью вид прав берётся из роли, имя по умолчанию — из роли и модели. */
  function resolveCreate(data: CreateAgent): Omit<Agent, "id"> {
    if (data.role_id === undefined) return data as Omit<Agent, "id">;
    const role = roleOf(data.role_id);
    const rights = checkRights(role, data.role);
    let name = data.name;
    if (name === undefined) {
      const model = getModelByKey(db, engineProvider(data.engine), data.model!);
      if (!model) throw new BoardError("bad_request", `модели ${data.model} нет в каталоге для движка ${data.engine}`);
      name = nameFor(role, model);
    }
    return { ...data, name, role: rights } as Omit<Agent, "id">;
  }

  // Модель из каталога для уровня; нет подходящей — undefined, агент создаётся без модели.
  function presetModel(preset: AgentPreset): string | undefined {
    return MODEL_TIER_CANDIDATES[preset.model_tier].find((id) => getModelByKey(db, engineProvider(preset.engine), id));
  }

  function createFromPreset(preset: AgentPreset): Agent {
    const { key: _key, title: _title, summary: _summary, model_tier: _tier, ...rest } = preset;
    const data = CreateAgentSchema.parse({ ...rest, model: presetModel(preset) });
    return AgentSchema.parse(insertAgent(db, data as Omit<Agent, "id">));
  }

  app.get("/api/agents/presets", async () => {
    const names = new Set(listAgents(db).map((a) => a.name));
    return AGENT_PRESETS.map((p) => ({ ...p, model: presetModel(p) ?? null, installed: names.has(p.name) }));
  });

  // Статический маршрут install важнее :key; ключа «install» среди готовых нет.
  app.post("/api/agents/presets/install", async () => {
    const created: Agent[] = [];
    const skipped: string[] = [];
    for (const preset of AGENT_PRESETS) {
      if (getAgentByName(db, preset.name)) {
        skipped.push(preset.name);
        continue;
      }
      created.push(createFromPreset(preset));
    }
    return { created, skipped };
  });

  app.post<{ Params: { key: string } }>("/api/agents/presets/:key", async (req, reply) => {
    const preset = AGENT_PRESETS.find((p) => p.key === req.params.key);
    if (!preset) throw new BoardError("not_found", `Готового агента ${req.params.key} нет`);
    const same = getAgentByName(db, preset.name);
    if (same?.archived_at !== undefined) throw archivedName(preset.name);
    if (same) {
      throw new BoardError("conflict", `Агент с именем ${preset.name} уже есть: переименуйте его или правьте существующего`);
    }
    const agent = createFromPreset(preset);
    reply.code(201);
    return agent;
  });

  // По умолчанию без архивных; archived=1 — только архивные.
  app.get<{ Querystring: { archived?: unknown } }>("/api/agents", async (req) => {
    const raw = req.query.archived;
    if (raw !== undefined && raw !== "0" && raw !== "1") {
      throw new BoardError("bad_request", "archived: 0 или 1");
    }
    const list = raw === "1" ? listArchivedAgents(db) : listActiveAgents(db);
    return list.map((a) => AgentSchema.parse(a));
  });

  // Архив вместо удаления: на агента ссылаются запуски, рейтинг и история.
  app.delete<{ Params: { id: string } }>("/api/agents/:id", async (req) => {
    const id = agentId(req.params.id);
    const agent = withTx(db, () => {
      const current = getAgent(db, id);
      if (!current) throw new BoardError("not_found", `Агент ${id} не найден`);
      if (current.archived_at === undefined) {
        if (agentBusy(db, id)) {
          throw new BoardError("conflict", `Агент ${current.name} выполняет задачу: сначала дождитесь или остановите`);
        }
        return setAgentArchived(db, id, nowSecond())!;
      }
      return current;
    });
    setAuditMeta(req, { target: `agent:${id}`, details: { name: agent.name, action: "archive" } });
    return AgentSchema.parse(agent);
  });

  app.post<{ Params: { id: string } }>("/api/agents/:id/restore", async (req) => {
    const id = agentId(req.params.id);
    if (!getAgent(db, id)) throw new BoardError("not_found", `Агент ${id} не найден`);
    const agent = setAgentArchived(db, id, null)!;
    setAuditMeta(req, { target: `agent:${id}`, details: { name: agent.name, action: "restore" } });
    return AgentSchema.parse(agent);
  });

  app.get<{ Params: { id: string } }>("/api/agents/:id", async (req) => {
    const id = agentId(req.params.id);
    const a = getAgent(db, id);
    if (!a) throw new BoardError("not_found", `Агент ${id} не найден`);
    return AgentSchema.parse(a);
  });

  app.post("/api/agents", async (req, reply) => {
    const data = parseBody(CreateAgentSchema, req.body);
    checkEngineModel(data.engine, data.model);
    const toInsert = resolveCreate(data);
    const same = getAgentByName(db, toInsert.name);
    if (same?.archived_at !== undefined) throw archivedName(toInsert.name);
    const agent = insertAgent(db, toInsert);
    setAuditMeta(req, { target: `agent:${agent.id}`, details: { name: agent.name, role: agent.role, engine: agent.engine } });
    reply.code(201);
    return AgentSchema.parse(agent);
  });

  // Статический маршрут batch не пересекается с :id — тот только GET и PATCH.
  app.post("/api/agents/batch", async (req, reply) => {
    const body = parseBody(BatchAgentsSchema, req.body);
    const role = roleOf(body.role_id);
    // сначала проверяем всё, чтобы при ошибке не создать ничего
    const plan = body.models.map((modelId) => {
      const model = getModel(db, modelId);
      if (!model) throw new BoardError("bad_request", `модели ${modelId} нет в каталоге`);
      const engine = modelEngine(model);
      if (!Object.hasOwn(engines, engine)) {
        throw new BoardError("bad_request", `модель ${modelId} (${model.model_id}): нет движка ${engine}`);
      }
      return { model, engine, name: nameFor(role, model) };
    });
    const created: Agent[] = [];
    const skipped: { model: number; name: string; reason: string }[] = [];
    withTx(db, () => {
      for (const { model, engine, name } of plan) {
        const same = getAgentByName(db, name);
        if (same) {
          const reason = same.archived_at !== undefined ? `агент с именем ${name} в архиве` : `агент с именем ${name} уже есть`;
          skipped.push({ model: model.id, name, reason });
          continue;
        }
        const data: Omit<Agent, "id"> = {
          name,
          role: role.rights,
          role_id: role.id,
          engine,
          model: model.model_id,
          allowed_commands: [],
        };
        if (body.instruction !== undefined && body.instruction.trim()) data.instruction = body.instruction;
        if (body.budget_usd !== undefined) data.budget_usd = body.budget_usd;
        created.push(AgentSchema.parse(insertAgent(db, data)));
      }
    });
    reply.code(created.length > 0 ? 201 : 200);
    setAuditMeta(req, {
      target: `role:${body.role_id}`,
      details: { created: created.map((a) => a.name), skipped: skipped.length },
    });
    return { created, skipped };
  });

  app.patch<{ Params: { id: string } }>("/api/agents/:id", async (req) => {
    const id = agentId(req.params.id);
    const current = getAgent(db, id);
    if (!current) throw new BoardError("not_found", `Агент ${id} не найден`);
    const patch = parseBody(UpdateAgentSchema, req.body);
    const roleId = patch.role_id !== undefined ? patch.role_id : (current.role_id ?? null);
    if (roleId !== null) {
      const rights = checkRights(roleOf(roleId), patch.role);
      if (patch.role_id !== undefined && patch.role_id !== null) patch.role = rights;
    }
    const engine = patch.engine ?? current.engine;
    const model = patch.model !== undefined ? patch.model : (current.model ?? null);
    checkEngineModel(engine, model);
    const agent = updateAgent(db, id, patch);
    if (!agent) throw new BoardError("not_found", `Агент ${id} не найден`);
    setAuditMeta(req, { target: `agent:${agent.id}`, details: { name: agent.name, fields: Object.keys(patch) } });
    return AgentSchema.parse(agent);
  });
}
