import type { DatabaseSync } from "node:sqlite";
import { AgentSchema, ModelSchema } from "@sheberhana/shared";
import type { Agent, Model, UpdateAgent, UpdateModel } from "@sheberhana/shared";
import { rethrowConflict } from "./tx.ts";

type Row = Record<string, unknown>;
type SqlValue = string | number | null;

function toAgent(row: Row): Agent {
  const obj: Record<string, unknown> = {
    id: row.id,
    name: row.name,
    role: row.role,
    engine: row.engine,
    allowed_commands: JSON.parse(row.allowed_commands as string),
  };
  for (const key of ["model", "instruction", "budget_usd", "budget_tokens", "level", "role_id", "archived_at"]) {
    if (row[key] !== null && row[key] !== undefined) obj[key] = row[key];
  }
  return AgentSchema.parse(obj);
}

export function insertAgent(db: DatabaseSync, agent: Omit<Agent, "id">): Agent {
  let id: number | bigint;
  try {
    id = db
      .prepare(
        `INSERT INTO agents (name, role, engine, model, instruction, allowed_commands, budget_usd, budget_tokens, level, role_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        agent.name,
        agent.role,
        agent.engine,
        agent.model ?? null,
        agent.instruction ?? null,
        JSON.stringify(agent.allowed_commands),
        agent.budget_usd ?? null,
        agent.budget_tokens ?? null,
        agent.level ?? null,
        agent.role_id ?? null,
      ).lastInsertRowid;
  } catch (err) {
    rethrowConflict(err, `Агент ${agent.name}`);
  }
  return toAgent(db.prepare("SELECT * FROM agents WHERE id = ?").get(Number(id))!);
}

/** Все агенты, и архивные: для истории, рейтинга и расхода. Для выбора исполнителя — listActiveAgents. */
export function listAgents(db: DatabaseSync): Agent[] {
  return db.prepare("SELECT * FROM agents ORDER BY id").all().map(toAgent);
}

/** Действующие агенты (не в архиве): их выбирают для задач и проверок и показывают в списках. */
export function listActiveAgents(db: DatabaseSync): Agent[] {
  return db.prepare("SELECT * FROM agents WHERE archived_at IS NULL ORDER BY id").all().map(toAgent);
}

export function listArchivedAgents(db: DatabaseSync): Agent[] {
  return db.prepare("SELECT * FROM agents WHERE archived_at IS NOT NULL ORDER BY id").all().map(toAgent);
}

/** Выполняет ли агент сейчас задачу (идущий запуск). */
export function agentBusy(db: DatabaseSync, id: number): boolean {
  return db.prepare("SELECT 1 AS x FROM runs WHERE agent_id = ? AND status = 'running' LIMIT 1").get(id) !== undefined;
}

/** Убирает агента в архив (повторно время не меняет) или возвращает (at = null). Строку не удаляет. */
export function setAgentArchived(db: DatabaseSync, id: number, at: string | null): Agent | undefined {
  if (at === null) db.prepare("UPDATE agents SET archived_at = NULL WHERE id = ?").run(id);
  else db.prepare("UPDATE agents SET archived_at = ? WHERE id = ? AND archived_at IS NULL").run(at, id);
  return getAgent(db, id);
}

export function getAgentByName(db: DatabaseSync, name: string): Agent | undefined {
  const row = db.prepare("SELECT * FROM agents WHERE name = ?").get(name);
  return row ? toAgent(row) : undefined;
}

export function getAgent(db: DatabaseSync, id: number): Agent | undefined {
  const row = db.prepare("SELECT * FROM agents WHERE id = ?").get(id);
  return row ? toAgent(row) : undefined;
}

export function updateAgent(db: DatabaseSync, id: number, patch: UpdateAgent): Agent | undefined {
  const sets: string[] = [];
  const params: SqlValue[] = [];
  for (const key of ["role", "engine", "model", "instruction", "budget_usd", "budget_tokens", "level", "role_id"] as const) {
    const value = patch[key];
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    params.push(value);
  }
  if (patch.allowed_commands !== undefined) {
    sets.push("allowed_commands = ?");
    params.push(JSON.stringify(patch.allowed_commands));
  }
  if (sets.length > 0) {
    db.prepare(`UPDATE agents SET ${sets.join(", ")} WHERE id = ?`).run(...params, id);
  }
  return getAgent(db, id);
}

/** Имя агента по умолчанию: `<ключ роли>-<короткое имя модели>` в нижнем регистре, пробелы → дефис. */
export function defaultAgentName(roleKey: string, model: Pick<Model, "name" | "model_id">): string {
  const short = (model.name || model.model_id).trim().toLowerCase().replace(/\s+/g, "-");
  return `${roleKey}-${short}`;
}

function toModel(row: Row): Model {
  return ModelSchema.parse({ ...row });
}

const PROVIDER_ENGINES: Record<string, string> = { anthropic: "claude", google: "antigravity", openai: "codex" };

function providerEngine(provider: string): string {
  return Object.hasOwn(PROVIDER_ENGINES, provider) ? PROVIDER_ENGINES[provider]! : provider;
}

export function insertModel(db: DatabaseSync, model: Omit<Model, "id">): Model {
  let id: number | bigint;
  try {
    id = db
      .prepare(
        `INSERT INTO models (provider, model_id, engine, name, tier, connection, price_input, price_output, price_cache_read, price_cache_write)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        model.provider,
        model.model_id,
        model.engine || providerEngine(model.provider),
        model.name || model.model_id,
        model.tier ?? null,
        model.connection,
        model.price_input,
        model.price_output,
        model.price_cache_read,
        model.price_cache_write,
      ).lastInsertRowid;
  } catch (err) {
    rethrowConflict(err, `Модель ${model.provider}/${model.model_id}`);
  }
  return toModel(db.prepare("SELECT * FROM models WHERE id = ?").get(Number(id))!);
}

export function listModels(db: DatabaseSync): Model[] {
  return db.prepare("SELECT * FROM models ORDER BY id").all().map(toModel);
}

export function getModel(db: DatabaseSync, id: number): Model | undefined {
  const row = db.prepare("SELECT * FROM models WHERE id = ?").get(id);
  return row ? toModel(row) : undefined;
}

export function getModelByKey(db: DatabaseSync, provider: string, model_id: string): Model | undefined {
  const row = db.prepare("SELECT * FROM models WHERE provider = ? AND model_id = ?").get(provider, model_id);
  return row ? toModel(row) : undefined;
}

export function updateModel(db: DatabaseSync, id: number, patch: UpdateModel): Model | undefined {
  const sets: string[] = [];
  const params: SqlValue[] = [];
  for (const key of ["name", "tier", "connection", "price_input", "price_output", "price_cache_read", "price_cache_write"] as const) {
    const value = patch[key];
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    params.push(value);
  }
  if (sets.length > 0) {
    db.prepare(`UPDATE models SET ${sets.join(", ")} WHERE id = ?`).run(...params, id);
  }
  return getModel(db, id);
}
