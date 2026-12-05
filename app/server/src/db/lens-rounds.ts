import type { DatabaseSync } from "node:sqlite";
import { LensFindingSchema, LensKeySchema } from "@sheberhana/shared";
import type { LensFinding, LensKey } from "@sheberhana/shared";

// Круги линз задачи (таблица lens_rounds): коммит, который смотрели линзы, линзы, давшие ответ, и итоговые находки
// круга (после привязки к диффу, понижений и Jev). По ним следующий круг знает прежние замечания и что изменилось.

export interface LensRound {
  id: number;
  head: string;
  lenses: LensKey[];
  findings: LensFinding[];
  created: string;
}

function list<T>(v: unknown, one: (x: unknown) => T | null): T[] {
  if (typeof v !== "string") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((x) => {
    const r = one(x);
    return r === null ? [] : [r];
  });
}

const lensOf = (x: unknown): LensKey | null => {
  const r = LensKeySchema.safeParse(x);
  return r.success ? r.data : null;
};
const findingOf = (x: unknown): LensFinding | null => {
  const r = LensFindingSchema.safeParse(x);
  return r.success ? r.data : null;
};

export function insertLensRound(
  db: DatabaseSync,
  r: { project_id: number; task_id: string; head: string; lenses: LensKey[]; findings: LensFinding[]; created: string },
): LensRound {
  const row = db
    .prepare("INSERT INTO lens_rounds (project_id, task_id, head, lenses, findings, created) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
    .get(r.project_id, r.task_id, r.head, JSON.stringify(r.lenses), JSON.stringify(r.findings), r.created) as { id: number | bigint };
  return { id: Number(row.id), head: r.head, lenses: [...r.lenses], findings: [...r.findings], created: r.created };
}

/** Круги задачи по порядку; битые записи находок пропускаются. */
export function listLensRounds(db: DatabaseSync, projectId: number, taskId: string): LensRound[] {
  const rows = db
    .prepare("SELECT id, head, lenses, findings, created FROM lens_rounds WHERE project_id = ? AND task_id = ? ORDER BY id")
    .all(projectId, taskId) as Record<string, unknown>[];
  return rows.map((row) => ({
    id: Number(row.id),
    head: String(row.head),
    lenses: list(row.lenses, lensOf),
    findings: list(row.findings, findingOf),
    created: String(row.created),
  }));
}
