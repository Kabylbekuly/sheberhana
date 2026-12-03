import type { DatabaseSync } from "node:sqlite";

// Архив идей (таблица idea_archives; миграция 20261201-spr-41-server-idea-archive).
// Строки чатов, оркестров, планов и задач не меняются.

type Row = Record<string, unknown>;

export interface IdeaArchive {
  idea_key: string;
  archived_at: string;
  archived_by: string;
}

function toArchive(row: Row): IdeaArchive {
  return {
    idea_key: String(row.idea_key),
    archived_at: String(row.archived_at),
    archived_by: String(row.archived_by),
  };
}

export function getIdeaArchive(db: DatabaseSync, key: string): IdeaArchive | undefined {
  const row = db
    .prepare("SELECT idea_key, archived_at, archived_by FROM idea_archives WHERE idea_key = ?")
    .get(key) as Row | undefined;
  return row ? toArchive(row) : undefined;
}

export function listIdeaArchives(db: DatabaseSync): Map<string, IdeaArchive> {
  const rows = db
    .prepare("SELECT idea_key, archived_at, archived_by FROM idea_archives")
    .all() as Row[];
  const out = new Map<string, IdeaArchive>();
  for (const r of rows) {
    const a = toArchive(r);
    out.set(a.idea_key, a);
  }
  return out;
}

/**
 * Помещает идею в архив; если уже в архиве — сохраняет исходное время и автора.
 * Возвращает текущую запись архива.
 */
export function archiveIdea(db: DatabaseSync, key: string, archivedBy: string, archivedAt: string): IdeaArchive {
  db.prepare(
    "INSERT OR IGNORE INTO idea_archives (idea_key, archived_at, archived_by) VALUES (?, ?, ?)",
  ).run(key, archivedAt, archivedBy);
  return getIdeaArchive(db, key)!;
}

/** Возвращает идею из архива; true — запись была и удалена, false — идея не была в архиве. */
export function unarchiveIdea(db: DatabaseSync, key: string): boolean {
  const res = db.prepare("DELETE FROM idea_archives WHERE idea_key = ?").run(key);
  return Number(res.changes) > 0;
}
