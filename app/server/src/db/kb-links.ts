import type { DatabaseSync } from "node:sqlite";
import { KbLinkKindSchema, KbLinkSourceKindSchema, TaskStatusSchema } from "@sheberhana/shared";
import type { KbLinkKind, KbLinkSourceKind, TaskStatus } from "@sheberhana/shared";
import { withTx } from "./tx.ts";

// Слой ссылок [[...]] базы знаний: только SQL и разбор строк. Разбор текста и поиск целей — в kb/links.ts.

type Row = Record<string, unknown>;

export type KbLinkRow = {
  id: number;
  project_id: number;
  from_kind: KbLinkSourceKind;
  from_id: string;
  to_kind: KbLinkKind;
  target: string;
  target_key: string;
  label: string | null;
  pos: number;
  pos_end: number;
  /** null — пустая ссылка. */
  to_id: string | null;
};

export type NewKbLink = Omit<KbLinkRow, "id" | "project_id" | "from_kind" | "from_id">;

function toLink(row: Row): KbLinkRow {
  return {
    id: Number(row.id),
    project_id: Number(row.project_id),
    from_kind: KbLinkSourceKindSchema.parse(row.from_kind),
    from_id: String(row.from_id),
    to_kind: KbLinkKindSchema.parse(row.to_kind),
    target: String(row.target),
    target_key: String(row.target_key),
    label: row.label === null || row.label === undefined ? null : String(row.label),
    pos: Number(row.pos),
    pos_end: Number(row.pos_end),
    to_id: row.to_id === null || row.to_id === undefined ? null : String(row.to_id),
  };
}

/** Заменяет все ссылки из источника на новый список (по порядку в тексте). */
export function replaceLinksFrom(
  db: DatabaseSync,
  projectId: number,
  fromKind: KbLinkSourceKind,
  fromId: string,
  links: NewKbLink[],
): void {
  withTx(db, () => {
    deleteLinksFrom(db, projectId, fromKind, fromId);
    const ins = db.prepare(
      `INSERT INTO kb_links (project_id, from_kind, from_id, to_kind, target, target_key, label, pos, pos_end, to_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const l of links) {
      ins.run(projectId, fromKind, fromId, l.to_kind, l.target, l.target_key, l.label, l.pos, l.pos_end, l.to_id);
    }
  });
}

export function deleteLinksFrom(db: DatabaseSync, projectId: number, fromKind: KbLinkSourceKind, fromId: string): void {
  db.prepare("DELETE FROM kb_links WHERE project_id = ? AND from_kind = ? AND from_id = ?").run(projectId, fromKind, fromId);
}

/** Ссылки из источника по порядку в тексте. */
export function listLinksFrom(db: DatabaseSync, projectId: number, fromKind: KbLinkSourceKind, fromId: string): KbLinkRow[] {
  return db
    .prepare("SELECT * FROM kb_links WHERE project_id = ? AND from_kind = ? AND from_id = ? ORDER BY pos, id")
    .all(projectId, fromKind, fromId)
    .map(toLink);
}

/** Ссылки на найденную цель. */
export function listLinksTo(db: DatabaseSync, projectId: number, toKind: KbLinkKind, toId: string): KbLinkRow[] {
  return db
    .prepare("SELECT * FROM kb_links WHERE project_id = ? AND to_kind = ? AND to_id = ? ORDER BY from_kind, from_id, pos, id")
    .all(projectId, toKind, toId)
    .map(toLink);
}

/** Все ссылки проекта; `toKind` — только этого вида цели. */
export function listProjectLinks(db: DatabaseSync, projectId: number, toKind?: KbLinkKind): KbLinkRow[] {
  if (toKind === undefined) {
    return db.prepare("SELECT * FROM kb_links WHERE project_id = ? ORDER BY id").all(projectId).map(toLink);
  }
  return db
    .prepare("SELECT * FROM kb_links WHERE project_id = ? AND to_kind = ? ORDER BY id")
    .all(projectId, toKind)
    .map(toLink);
}

export function setLinkTarget(db: DatabaseSync, id: number, toId: string | null): void {
  db.prepare("UPDATE kb_links SET to_id = ? WHERE id = ?").run(toId, id);
}

export function deleteProjectLinks(db: DatabaseSync, projectId: number): void {
  db.prepare("DELETE FROM kb_links WHERE project_id = ?").run(projectId);
}

/** Ссылки проекта уже разобраны по всем страницам и задачам. */
export function linksIndexed(db: DatabaseSync, projectId: number): boolean {
  return db.prepare("SELECT 1 AS x FROM kb_links_indexed WHERE project_id = ?").get(projectId) !== undefined;
}

export function markLinksIndexed(db: DatabaseSync, projectId: number): void {
  db.prepare("INSERT OR IGNORE INTO kb_links_indexed (project_id) VALUES (?)").run(projectId);
}

/** Задача для ссылок: заголовок, статус, тело, родитель; без журнала. */
export type LinkTask = { id: string; title: string; status: TaskStatus; body: string; parent_id: string | null };

function toLinkTask(r: Row): LinkTask {
  return {
    id: String(r.id),
    title: String(r.title),
    status: TaskStatusSchema.parse(r.status),
    body: String(r.body ?? ""),
    parent_id: r.parent_id === null || r.parent_id === undefined ? null : String(r.parent_id),
  };
}

export function getLinkTask(db: DatabaseSync, projectId: number, id: string): LinkTask | undefined {
  const r = db.prepare("SELECT id, title, status, body, parent_id FROM tasks WHERE project_id = ? AND id = ?").get(projectId, id);
  return r ? toLinkTask(r) : undefined;
}

export function listLinkTasks(db: DatabaseSync, projectId: number): LinkTask[] {
  return db
    .prepare("SELECT id, title, status, body, parent_id FROM tasks WHERE project_id = ? ORDER BY id")
    .all(projectId)
    .map(toLinkTask);
}
