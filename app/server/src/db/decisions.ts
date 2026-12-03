import type { DatabaseSync } from "node:sqlite";
import { DecisionSchema } from "@sheberhana/shared";
import type { Decision, DecisionSourceKind, DecisionStatus } from "@sheberhana/shared";
import { withTx } from "./tx.ts";

// Решения проекта (таблица decisions; миграция 20261130-spr-40-server-adr).

type Row = Record<string, unknown>;

function parseScope(raw: unknown): string[] {
  try {
    const v = JSON.parse(String(raw)) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function toDecision(row: Row): Decision {
  return DecisionSchema.parse({
    id: Number(row.id),
    project_id: Number(row.project_id),
    num: Number(row.num),
    title: String(row.title),
    status: String(row.status),
    context: String(row.context),
    decision: String(row.decision),
    alternatives: String(row.alternatives),
    consequences: String(row.consequences),
    scope: parseScope(row.scope),
    source_kind: String(row.source_kind),
    source_ref: String(row.source_ref),
    superseded_by: row.superseded_by === null || row.superseded_by === undefined ? null : Number(row.superseded_by),
    author: String(row.author),
    created: String(row.created),
    decided: row.decided === null || row.decided === undefined ? null : String(row.decided),
  });
}

export interface DecisionFilter {
  status?: DecisionStatus[];
  source_kind?: DecisionSourceKind;
  source_ref?: string;
}

/** Решения проекта, новые первыми (по num убыванию). */
export function listDecisions(db: DatabaseSync, projectId: number, filter: DecisionFilter = {}): Decision[] {
  const where = ["project_id = ?"];
  const params: (string | number)[] = [projectId];
  if (filter.status && filter.status.length > 0) {
    where.push(`status IN (${filter.status.map(() => "?").join(", ")})`);
    params.push(...filter.status);
  }
  if (filter.source_kind !== undefined) {
    where.push("source_kind = ?");
    params.push(filter.source_kind);
  }
  if (filter.source_ref !== undefined) {
    where.push("source_ref = ?");
    params.push(filter.source_ref);
  }
  const rows = db.prepare(`SELECT * FROM decisions WHERE ${where.join(" AND ")} ORDER BY num DESC`).all(...params) as Row[];
  return rows.map(toDecision);
}

export function getDecision(db: DatabaseSync, projectId: number, num: number): Decision | undefined {
  const row = db.prepare("SELECT * FROM decisions WHERE project_id = ? AND num = ?").get(projectId, num) as Row | undefined;
  return row ? toDecision(row) : undefined;
}

export interface NewDecision {
  project_id: number;
  title: string;
  status?: "proposed" | "accepted";
  context?: string;
  decision?: string;
  alternatives?: string;
  consequences?: string;
  scope?: string[];
  source_kind?: DecisionSourceKind;
  source_ref?: string;
  author?: string;
  time: string;
}

/** Новое решение со следующим номером в проекте. */
export function insertDecision(db: DatabaseSync, d: NewDecision): Decision {
  return withTx(db, () => {
    const row = db.prepare("SELECT COALESCE(MAX(num), 0) + 1 AS n FROM decisions WHERE project_id = ?").get(d.project_id) as Row;
    const num = Number(row.n);
    const status = d.status ?? "proposed";
    db.prepare(
      `INSERT INTO decisions (project_id, num, title, status, context, decision, alternatives, consequences, scope,
         source_kind, source_ref, author, created, decided)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      d.project_id,
      num,
      d.title,
      status,
      d.context ?? "",
      d.decision ?? "",
      d.alternatives ?? "",
      d.consequences ?? "",
      JSON.stringify(d.scope ?? []),
      d.source_kind ?? "manual",
      d.source_ref ?? "",
      d.author ?? "",
      d.time,
      status === "accepted" ? d.time : null,
    );
    return getDecision(db, d.project_id, num)!;
  });
}

export interface DecisionPatch {
  title?: string;
  context?: string;
  decision?: string;
  alternatives?: string;
  consequences?: string;
  scope?: string[];
  status?: DecisionStatus;
  superseded_by?: number | null;
  decided?: string | null;
}

export function updateDecision(db: DatabaseSync, projectId: number, num: number, patch: DecisionPatch): Decision | undefined {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  const set = (col: string, v: string | number | null) => {
    sets.push(`${col} = ?`);
    params.push(v);
  };
  if (patch.title !== undefined) set("title", patch.title);
  if (patch.context !== undefined) set("context", patch.context);
  if (patch.decision !== undefined) set("decision", patch.decision);
  if (patch.alternatives !== undefined) set("alternatives", patch.alternatives);
  if (patch.consequences !== undefined) set("consequences", patch.consequences);
  if (patch.scope !== undefined) set("scope", JSON.stringify(patch.scope));
  if (patch.status !== undefined) set("status", patch.status);
  if (patch.superseded_by !== undefined) set("superseded_by", patch.superseded_by);
  if (patch.decided !== undefined) set("decided", patch.decided);
  if (sets.length > 0) db.prepare(`UPDATE decisions SET ${sets.join(", ")} WHERE project_id = ? AND num = ?`).run(...params, projectId, num);
  return getDecision(db, projectId, num);
}
