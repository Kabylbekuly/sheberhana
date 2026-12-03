import type { DatabaseSync } from "node:sqlite";
import {
  AUDIT_GENESIS_HASH,
  AuditActorSchema,
  AuditEntrySchema,
  AuditPageSchema,
  AuditVerifySchema,
} from "@sheberhana/shared";
import type { AuditActor, AuditEntry, AuditPage, AuditVerify } from "@sheberhana/shared";
import { canonicalJson, computeAuditHash, sanitizeAuditDetails } from "../core/audit.ts";
import { nowSecond } from "../core/time.ts";
import { withTx } from "./tx.ts";

// Журнал действий audit_log — строго только вставка и чтение.
// Никаких update и delete в этом модуле нет: подмена строки в базе нарушает цепочку SHA-256.

type Row = Record<string, unknown>;
type SqlValue = string | number | null;

export interface NewAuditEntry {
  at?: string;
  actor: AuditActor;
  action: string;
  target?: string;
  project_id?: number | null;
  details?: Record<string, unknown>;
}

function parseDetailsForRead(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || raw === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function toAuditEntry(row: Row): AuditEntry {
  return AuditEntrySchema.parse({
    id: Number(row.id),
    at: row.at,
    actor: row.actor,
    action: row.action,
    target: row.target,
    project_id: row.project_id === null || row.project_id === undefined ? null : Number(row.project_id),
    details: parseDetailsForRead(row.details),
    prev_hash: row.prev_hash,
    hash: row.hash,
  });
}

/** Атомарно добавляет запись в конец цепочки audit_log и возвращает её. */
export function insertAudit(db: DatabaseSync, data: NewAuditEntry): AuditEntry {
  const actor = AuditActorSchema.parse(data.actor);
  const action = data.action.trim();
  if (action === "") throw new Error("audit_log: пустой action");
  const at = data.at ?? nowSecond();
  const target = data.target ?? "";
  const project_id = data.project_id ?? null;
  const details = data.details ?? {};
  const detailsJson = canonicalJson(details);
  const normalizedDetails = JSON.parse(detailsJson) as Record<string, unknown>;

  return withTx(db, () => {
    const last = db.prepare("SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1").get() as { hash: string } | undefined;
    const prev_hash = last ? last.hash : AUDIT_GENESIS_HASH;
    const hash = computeAuditHash(prev_hash, { at, actor, action, target, project_id, details: normalizedDetails });
    const res = db
      .prepare(
        `INSERT INTO audit_log (at, actor, action, target, project_id, details, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(at, actor, action, target, project_id, detailsJson, prev_hash, hash);
    return AuditEntrySchema.parse({
      id: Number(res.lastInsertRowid),
      at,
      actor,
      action,
      target,
      project_id,
      details: normalizedDetails,
      prev_hash,
      hash,
    });
  });
}

/** Очищает details от секретов и дописывает запись в audit_log. */
export function recordAudit(
  db: DatabaseSync,
  data: NewAuditEntry,
  opts?: { secrets?: readonly string[] },
): AuditEntry {
  const details = sanitizeAuditDetails(data.details ?? {}, opts);
  return insertAudit(db, { ...data, details });
}

export function getAuditEntry(db: DatabaseSync, id: number): AuditEntry | undefined {
  const row = db.prepare("SELECT * FROM audit_log WHERE id = ?").get(id);
  return row ? toAuditEntry(row) : undefined;
}

export interface ListAuditFilter {
  project_id?: number | undefined;
  actor?: string | undefined;
  limit?: number | undefined;
  before?: number | undefined;
}

/** Страница журнала от новых записей к старым (курсор `before` — id записи). */
export function listAudit(db: DatabaseSync, filter: ListAuditFilter = {}): AuditPage {
  const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
  const where: string[] = [];
  const params: SqlValue[] = [];
  if (filter.project_id !== undefined) {
    where.push("project_id = ?");
    params.push(filter.project_id);
  }
  if (filter.actor !== undefined && filter.actor !== "") {
    where.push("actor = ?");
    params.push(filter.actor);
  }
  if (filter.before !== undefined) {
    where.push("id < ?");
    params.push(filter.before);
  }
  let sql = "SELECT * FROM audit_log";
  if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
  sql += " ORDER BY id DESC LIMIT ?";
  params.push(limit + 1);

  const rows = db.prepare(sql).all(...params);
  const hasMore = rows.length > limit;
  const items = (hasMore ? rows.slice(0, limit) : rows).map(toAuditEntry);
  const next_before = hasMore && items.length > 0 ? items[items.length - 1]!.id : null;
  return AuditPageSchema.parse({ items, next_before });
}

/** Проходит всю цепочку audit_log с начала до конца и проверяет prev_hash и SHA-256 каждой записи. */
export function verifyAuditChain(db: DatabaseSync): AuditVerify {
  const stmt = db.prepare(
    "SELECT id, at, actor, action, target, project_id, details, prev_hash, hash FROM audit_log ORDER BY id ASC",
  );
  let checked = 0;
  let expectedPrev = AUDIT_GENESIS_HASH;

  for (const row of stmt.iterate()) {
    checked++;
    const id = Number(row.id);
    if (
      typeof row.at !== "string" ||
      typeof row.actor !== "string" ||
      typeof row.action !== "string" ||
      typeof row.target !== "string" ||
      typeof row.details !== "string" ||
      typeof row.prev_hash !== "string" ||
      typeof row.hash !== "string"
    ) {
      return AuditVerifySchema.parse({ ok: false, checked, broken_at: id });
    }
    if (row.prev_hash !== expectedPrev) {
      return AuditVerifySchema.parse({ ok: false, checked, broken_at: id });
    }

    let parsedDetails: unknown;
    try {
      parsedDetails = JSON.parse(row.details);
    } catch {
      return AuditVerifySchema.parse({ ok: false, checked, broken_at: id });
    }
    if (!parsedDetails || typeof parsedDetails !== "object" || Array.isArray(parsedDetails)) {
      return AuditVerifySchema.parse({ ok: false, checked, broken_at: id });
    }
    if (canonicalJson(parsedDetails) !== row.details) {
      return AuditVerifySchema.parse({ ok: false, checked, broken_at: id });
    }

    const project_id = row.project_id === null || row.project_id === undefined ? null : Number(row.project_id);
    const expectedHash = computeAuditHash(row.prev_hash, {
      at: row.at,
      actor: row.actor,
      action: row.action,
      target: row.target,
      project_id,
      details: parsedDetails as Record<string, unknown>,
    });
    if (row.hash !== expectedHash) {
      return AuditVerifySchema.parse({ ok: false, checked, broken_at: id });
    }
    expectedPrev = row.hash;
  }

  return AuditVerifySchema.parse({ ok: true, checked });
}
