import type { DatabaseSync } from "node:sqlite";
import { STALL_CASES_KEEP, StallSnapshotSchema } from "@sheberhana/shared";
import type { StallCase, StallSnapshot } from "@sheberhana/shared";

// Журнал остановок службы (таблица service_stalls): переживает перезапуск.

export interface NewStall {
  /** Мс эпохи. */
  at: number;
  ms: number;
  snapshot: StallSnapshot;
  cause: string;
}

/** Пишет случай и оставляет только STALL_CASES_KEEP самых свежих (по at, затем id). */
export function addStall(db: DatabaseSync, s: NewStall): number {
  db.exec("BEGIN IMMEDIATE");
  try {
    const res = db
      .prepare("INSERT INTO service_stalls (at, ms, snapshot, cause) VALUES (?, ?, ?, ?)")
      .run(s.at, Math.round(s.ms), JSON.stringify(s.snapshot), s.cause);
    db.prepare(
      "DELETE FROM service_stalls WHERE id NOT IN (SELECT id FROM service_stalls ORDER BY at DESC, id DESC LIMIT ?)",
    ).run(STALL_CASES_KEEP);
    db.exec("COMMIT");
    return Number(res.lastInsertRowid);
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // транзакция уже закрыта
    }
    throw err;
  }
}

/** Случаи не старше sinceMs от now, свежие первыми; строки с битым снимком пропускаются. */
export function listStalls(db: DatabaseSync, sinceMs: number, now: number): StallCase[] {
  const rows = db
    .prepare("SELECT id, at, ms, snapshot, cause FROM service_stalls WHERE at >= ? ORDER BY at DESC, id DESC")
    .all(now - sinceMs) as Array<Record<string, unknown>>;
  const out: StallCase[] = [];
  for (const row of rows) {
    let raw: unknown;
    try {
      raw = JSON.parse(String(row.snapshot));
    } catch {
      continue;
    }
    const snap = StallSnapshotSchema.safeParse(raw);
    if (!snap.success) continue;
    out.push({
      id: Number(row.id),
      at: Number(row.at),
      ms: Number(row.ms),
      snapshot: snap.data,
      cause: String(row.cause),
    });
  }
  return out;
}
