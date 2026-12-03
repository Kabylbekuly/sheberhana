import type { DatabaseSync } from "node:sqlite";
import {
  ORCHESTRA_DEFAULT_MAX_COST,
  ORCHESTRA_DEFAULT_MAX_ROUNDS,
  OrchestraBuildSchema,
  OrchestraMessageAuthorSchema,
  OrchestraMessageSchema,
  OrchestraRoleSchema,
  OrchestraSchema,
  RoleKeySchema,
} from "@sheberhana/shared";
import type {
  AgentRole,
  Orchestra,
  OrchestraBuild,
  OrchestraMessage,
  OrchestraMessageKind,
  OrchestraPhase,
  OrchestraRole,
} from "@sheberhana/shared";
import { rethrowConflict, withTx } from "./tx.ts";

type Row = Record<string, unknown>;
type SqlValue = string | number | null;

// --- оркестры

export type NewOrchestra = {
  kind?: Orchestra["kind"];
  source_id?: number | null;
  project_id: number;
  goal: string;
  autopilot?: boolean;
  autopilot_swarm?: boolean;
  max_rounds?: number;
  max_cost?: number;
  created: string;
};

export type CreatedOrchestra = {
  orchestra: Orchestra;
  build: OrchestraBuild;
};

export type OrchestraPatch = Partial<
  Pick<
    Orchestra,
    "goal" | "status" | "autopilot" | "autopilot_swarm" | "max_rounds" | "max_cost" | "plan_id" | "main_task_id" | "report"
  >
> & {
  updated: string;
};

function toOrchestra(row: Row): Orchestra {
  return OrchestraSchema.parse({
    kind: row.kind,
    source_id: row.source_id,
    id: row.id,
    project_id: row.project_id,
    goal: row.goal,
    status: row.status,
    autopilot: row.autopilot === 1,
    autopilot_swarm: row.autopilot_swarm === 1,
    max_rounds: row.max_rounds,
    max_cost: row.max_cost,
    plan_id: row.plan_id ?? null,
    main_task_id: row.main_task_id ?? null,
    report: row.report,
    created: row.created,
    updated: row.updated,
  });
}

/** Создаёт оркестр и сразу первую сборку чата (№1) в одной транзакции. */
export function insertOrchestra(db: DatabaseSync, data: NewOrchestra): CreatedOrchestra {
  return withTx(db, () => {
    const res = db
      .prepare(
        `INSERT INTO orchestras (project_id, goal, status, autopilot, autopilot_swarm, max_rounds, max_cost, plan_id, main_task_id, created, updated, kind, source_id)
         VALUES (?, ?, 'running', ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
      )
      .run(
        data.project_id,
        data.goal,
        data.autopilot ? 1 : 0,
        data.autopilot_swarm ? 1 : 0,
        data.max_rounds ?? ORCHESTRA_DEFAULT_MAX_ROUNDS,
        data.max_cost ?? ORCHESTRA_DEFAULT_MAX_COST,
        data.created,
        data.created,
        data.kind ?? "build",
        data.source_id ?? null,
      );
    const orchestraId = Number(res.lastInsertRowid);
    const buildRes = db
      .prepare(
        `INSERT INTO orchestra_builds (orchestra_id, number, status, summary, created, updated)
         VALUES (?, 1, 'running', '', ?, ?)`,
      )
      .run(orchestraId, data.created, data.created);
    const buildId = Number(buildRes.lastInsertRowid);
    return {
      orchestra: getOrchestra(db, orchestraId)!,
      build: getOrchestraBuild(db, buildId)!,
    };
  });
}

export function getOrchestra(db: DatabaseSync, id: number): Orchestra | undefined {
  const row = db.prepare("SELECT * FROM orchestras WHERE id = ?").get(id);
  return row ? toOrchestra(row) : undefined;
}

export function listOrchestras(db: DatabaseSync, projectId: number, kind?: Orchestra["kind"]): Orchestra[] {
  if (kind !== undefined) return db.prepare("SELECT * FROM orchestras WHERE project_id = ? AND kind = ? ORDER BY id DESC").all(projectId, kind).map(toOrchestra);
  return db.prepare("SELECT * FROM orchestras WHERE project_id = ? ORDER BY id DESC").all(projectId).map(toOrchestra);
}

/** Номер последней сборки и число сообщений всех сборок по оркестрам проекта — одним запросом. */
export function orchestraListStats(db: DatabaseSync, projectId: number): Map<number, { build: number; messages: number }> {
  const rows = db
    .prepare(
      `SELECT o.id,
         (SELECT MAX(b.number) FROM orchestra_builds b WHERE b.orchestra_id = o.id) AS build,
         (SELECT COUNT(*) FROM orchestra_messages m JOIN orchestra_builds b ON b.id = m.build_id WHERE b.orchestra_id = o.id) AS messages
       FROM orchestras o WHERE o.project_id = ?`,
    )
    .all(projectId);
  return new Map(rows.map((r) => [Number(r.id), { build: r.build == null ? 1 : Number(r.build), messages: Number(r.messages) }]));
}

export function updateOrchestra(db: DatabaseSync, id: number, patch: OrchestraPatch): Orchestra {
  const sets: string[] = [];
  const values: SqlValue[] = [];
  for (const col of ["goal", "status", "max_rounds", "max_cost", "plan_id", "main_task_id", "report"] as const) {
    const v = patch[col];
    if (v === undefined) continue;
    sets.push(`${col} = ?`);
    values.push(v);
  }
  if (patch.autopilot !== undefined) {
    sets.push("autopilot = ?");
    values.push(patch.autopilot ? 1 : 0);
  }
  if (patch.autopilot_swarm !== undefined) {
    sets.push("autopilot_swarm = ?");
    values.push(patch.autopilot_swarm ? 1 : 0);
  }
  sets.push("updated = ?");
  values.push(patch.updated);
  db.prepare(`UPDATE orchestras SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  const orchestra = getOrchestra(db, id);
  if (!orchestra) throw new Error(`Оркестр ${id} не найден`);
  return orchestra;
}

// --- сборки чата

export type OrchestraBuildPatch = Partial<Pick<OrchestraBuild, "status" | "summary" | "spec" | "contract" | "plan_id">> & {
  updated: string;
};

function toOrchestraBuild(row: Row): OrchestraBuild {
  return OrchestraBuildSchema.parse({
    id: row.id,
    orchestra_id: row.orchestra_id,
    number: row.number,
    status: row.status,
    summary: row.summary,
    spec: row.spec,
    contract: row.contract,
    plan_id: row.plan_id ?? null,
    created: row.created,
    updated: row.updated,
  });
}

export function getOrchestraBuild(db: DatabaseSync, id: number): OrchestraBuild | undefined {
  const row = db.prepare("SELECT * FROM orchestra_builds WHERE id = ?").get(id);
  return row ? toOrchestraBuild(row) : undefined;
}

export function listOrchestraBuilds(db: DatabaseSync, orchestraId: number): OrchestraBuild[] {
  return db
    .prepare("SELECT * FROM orchestra_builds WHERE orchestra_id = ? ORDER BY number ASC")
    .all(orchestraId)
    .map(toOrchestraBuild);
}

export function latestOrchestraBuild(db: DatabaseSync, orchestraId: number): OrchestraBuild | undefined {
  const row = db
    .prepare("SELECT * FROM orchestra_builds WHERE orchestra_id = ? ORDER BY number DESC LIMIT 1")
    .get(orchestraId);
  return row ? toOrchestraBuild(row) : undefined;
}

export function updateOrchestraBuild(db: DatabaseSync, id: number, patch: OrchestraBuildPatch): OrchestraBuild {
  const sets: string[] = [];
  const values: SqlValue[] = [];
  for (const col of ["status", "summary", "spec", "contract", "plan_id"] as const) {
    const v = patch[col];
    if (v === undefined) continue;
    sets.push(`${col} = ?`);
    values.push(v);
  }
  sets.push("updated = ?");
  values.push(patch.updated);
  db.prepare(`UPDATE orchestra_builds SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  const build = getOrchestraBuild(db, id);
  if (!build) throw new Error(`Сборка оркестра ${id} не найдена`);
  return build;
}

/** Сборка, из итога которой собран план (`plan_id`). */
export function findBuildByPlan(db: DatabaseSync, planId: number): OrchestraBuild | undefined {
  const row = db.prepare("SELECT * FROM orchestra_builds WHERE plan_id = ? ORDER BY id DESC LIMIT 1").get(planId);
  return row ? toOrchestraBuild(row) : undefined;
}

/**
 * Создаёт новую сборку чата (номер +1), переводит прежнюю в `rebuilt`
 * и по умолчанию копирует в новую сборку роли прежней.
 */
export function createOrchestraBuild(
  db: DatabaseSync,
  orchestraId: number,
  created: string,
  opts: { copyRoles?: boolean } = {},
): OrchestraBuild {
  return withTx(db, () => {
    if (!getOrchestra(db, orchestraId)) throw new Error(`Оркестр ${orchestraId} не найден`);
    const prev = latestOrchestraBuild(db, orchestraId);
    const nextNumber = prev ? prev.number + 1 : 1;
    if (prev) {
      db.prepare("UPDATE orchestra_builds SET status = 'rebuilt', updated = ? WHERE id = ?").run(created, prev.id);
    }
    const res = db
      .prepare(
        `INSERT INTO orchestra_builds (orchestra_id, number, status, summary, created, updated)
         VALUES (?, ?, 'running', '', ?, ?)`,
      )
      .run(orchestraId, nextNumber, created, created);
    const buildId = Number(res.lastInsertRowid);
    if (prev && opts.copyRoles !== false) {
      copyOrchestraRoles(db, prev.id, buildId);
    }
    return getOrchestraBuild(db, buildId)!;
  });
}

// --- роли сборки

export type NewOrchestraRole = {
  build_id: number;
  key: string;
  title: string;
  rights: AgentRole;
  instruction?: string;
  agent_id?: number | null;
  phase: OrchestraPhase;
  knowledge?: string[];
  from_role?: string | null;
};

export type OrchestraRolePatch = Partial<
  Pick<OrchestraRole, "title" | "rights" | "instruction" | "agent_id" | "phase" | "knowledge" | "from_role">
>;

function toOrchestraRole(row: Row): OrchestraRole {
  return OrchestraRoleSchema.parse({
    id: row.id,
    build_id: row.build_id,
    key: row.key,
    title: row.title,
    rights: row.rights,
    instruction: row.instruction,
    agent_id: row.agent_id ?? null,
    phase: row.phase,
    knowledge: JSON.parse(String(row.knowledge)),
    from_role: row.from_role ?? null,
  });
}

export function getOrchestraRole(db: DatabaseSync, id: number): OrchestraRole | undefined {
  const row = db.prepare("SELECT * FROM orchestra_roles WHERE id = ?").get(id);
  return row ? toOrchestraRole(row) : undefined;
}

export function getOrchestraRoleByKey(db: DatabaseSync, buildId: number, key: string): OrchestraRole | undefined {
  const row = db.prepare("SELECT * FROM orchestra_roles WHERE build_id = ? AND key = ?").get(buildId, key);
  return row ? toOrchestraRole(row) : undefined;
}

export function listOrchestraRoles(db: DatabaseSync, buildId: number): OrchestraRole[] {
  return db
    .prepare("SELECT * FROM orchestra_roles WHERE build_id = ? ORDER BY id ASC")
    .all(buildId)
    .map(toOrchestraRole);
}

export function insertOrchestraRole(db: DatabaseSync, role: NewOrchestraRole): OrchestraRole {
  const key = RoleKeySchema.parse(role.key);
  const fromRole = role.from_role == null ? null : RoleKeySchema.parse(role.from_role);
  let id: number | bigint;
  try {
    id = db
      .prepare(
        `INSERT INTO orchestra_roles (build_id, key, title, rights, instruction, agent_id, phase, knowledge, from_role)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        role.build_id,
        key,
        role.title,
        role.rights,
        role.instruction ?? "",
        role.agent_id ?? null,
        role.phase,
        JSON.stringify(role.knowledge ?? []),
        fromRole,
      ).lastInsertRowid;
  } catch (err) {
    rethrowConflict(err, `Роль оркестра ${key}`);
  }
  return getOrchestraRole(db, Number(id))!;
}

export function updateOrchestraRole(
  db: DatabaseSync,
  id: number,
  patch: OrchestraRolePatch,
): OrchestraRole | undefined {
  const sets: string[] = [];
  const values: SqlValue[] = [];
  for (const col of ["title", "rights", "instruction", "agent_id", "phase"] as const) {
    const v = patch[col];
    if (v === undefined) continue;
    sets.push(`${col} = ?`);
    values.push(v);
  }
  if (patch.knowledge !== undefined) {
    sets.push("knowledge = ?");
    values.push(JSON.stringify(patch.knowledge));
  }
  if (patch.from_role !== undefined) {
    sets.push("from_role = ?");
    values.push(patch.from_role === null ? null : RoleKeySchema.parse(patch.from_role));
  }
  if (sets.length > 0) {
    db.prepare(`UPDATE orchestra_roles SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  }
  return getOrchestraRole(db, id);
}

export function deleteOrchestraRole(db: DatabaseSync, id: number): boolean {
  return db.prepare("DELETE FROM orchestra_roles WHERE id = ?").run(id).changes > 0;
}

export function deleteOrchestraRoleByKey(db: DatabaseSync, buildId: number, key: string): boolean {
  return db.prepare("DELETE FROM orchestra_roles WHERE build_id = ? AND key = ?").run(buildId, key).changes > 0;
}

/** Копирует роли одной сборки в другую в исходном порядке. */
export function copyOrchestraRoles(db: DatabaseSync, fromBuildId: number, toBuildId: number): OrchestraRole[] {
  return withTx(db, () => {
    const rows = db
      .prepare(
        `SELECT key, title, rights, instruction, agent_id, phase, knowledge, from_role
         FROM orchestra_roles WHERE build_id = ? ORDER BY id ASC`,
      )
      .all(fromBuildId);
    const ins = db.prepare(
      `INSERT INTO orchestra_roles (build_id, key, title, rights, instruction, agent_id, phase, knowledge, from_role)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of rows) {
      try {
        ins.run(
          toBuildId,
          r.key as string,
          r.title as string,
          r.rights as string,
          r.instruction as string,
          (r.agent_id ?? null) as number | null,
          r.phase as string,
          r.knowledge as string,
          (r.from_role ?? null) as string | null,
        );
      } catch (err) {
        rethrowConflict(err, `Роль оркестра ${String(r.key)}`);
      }
    }
    return listOrchestraRoles(db, toBuildId);
  });
}

// --- сообщения сборки

export type NewOrchestraMessage = {
  build_id: number;
  author: string;
  to?: string[];
  kind: OrchestraMessageKind;
  text: string;
  reply_to?: number | null;
  blocking?: boolean;
  round?: number;
  run_id?: number | null;
  task_id?: string | null;
  created: string;
};

function toOrchestraMessage(row: Row): OrchestraMessage {
  return OrchestraMessageSchema.parse({
    id: row.id,
    build_id: row.build_id,
    author: row.author,
    to: JSON.parse(String(row.to)),
    kind: row.kind,
    text: row.text,
    reply_to: row.reply_to ?? null,
    blocking: row.blocking === 1,
    round: row.round,
    run_id: row.run_id ?? null,
    task_id: row.task_id ?? null,
    created: row.created,
  });
}

export function getOrchestraMessage(db: DatabaseSync, id: number): OrchestraMessage | undefined {
  const row = db.prepare("SELECT * FROM orchestra_messages WHERE id = ?").get(id);
  return row ? toOrchestraMessage(row) : undefined;
}

export function insertOrchestraMessage(db: DatabaseSync, msg: NewOrchestraMessage): OrchestraMessage {
  const author = OrchestraMessageAuthorSchema.parse(msg.author);
  const to = (msg.to ?? []).map((k) => RoleKeySchema.parse(k));
  const res = db
    .prepare(
      `INSERT INTO orchestra_messages (build_id, author, "to", kind, text, reply_to, blocking, round, run_id, task_id, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      msg.build_id,
      author,
      JSON.stringify(to),
      msg.kind,
      msg.text,
      msg.reply_to ?? null,
      msg.blocking ? 1 : 0,
      msg.round ?? 0,
      msg.run_id ?? null,
      msg.task_id ?? null,
      msg.created,
    );
  return getOrchestraMessage(db, Number(res.lastInsertRowid))!;
}

/** Все сообщения сборки в порядке добавления (по id). */
export function listOrchestraMessages(db: DatabaseSync, buildId: number): OrchestraMessage[] {
  return db
    .prepare("SELECT * FROM orchestra_messages WHERE build_id = ? ORDER BY id ASC")
    .all(buildId)
    .map(toOrchestraMessage);
}

/** Сообщения сборки после указанного id (для догрузки по порядку). */
export function listOrchestraMessagesAfter(
  db: DatabaseSync,
  buildId: number,
  afterId: number,
): OrchestraMessage[] {
  return db
    .prepare("SELECT * FROM orchestra_messages WHERE build_id = ? AND id > ? ORDER BY id ASC")
    .all(buildId, afterId)
    .map(toOrchestraMessage);
}
