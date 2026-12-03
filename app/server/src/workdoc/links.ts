import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { DocLinkSchema, DocLinkStatusSchema, DocLinkTaskSchema, DocVariantSchema, pendingAnchorKey } from "@sheberhana/shared";
import type { DocLink, DocLinkKind, DocLinkStatus, DocLinkTask, DocMargin, DocVariant } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { withTx } from "../db/tx.ts";
import { whoName } from "./store.ts";

// Связи «абзац рабочего документа ↔ задача» (таблица doc_links). Значения проверяются схемами shared до записи,
// UPDATE и чтение по id из запроса — всегда с условием project_id. Битая строка пропускается с записью в лог.

type Row = Record<string, SQLOutputValue>;

export type NewDocLink = {
  project_id: number;
  page_id: number;
  /** Ключ якоря; без него — `link-<id связи>`. */
  anchor?: string;
  kind: DocLinkKind;
  status: DocLinkStatus;
  plan_id?: number | null;
  task_id?: string | null;
  author: string;
  excerpt: string;
  variant: DocVariant;
  error?: string | null;
};

export type DocLinkPatch = Partial<Pick<DocLink, "anchor" | "status" | "plan_id" | "task_id" | "excerpt" | "variant" | "error">>;

function badLink(e: unknown): BoardError {
  const msg = e instanceof Error ? e.message : String(e);
  return new BoardError("bad_request", `Некорректная связь документа: ${msg}`);
}

/** Строка → связь; битая (вариант не по схеме, неизвестный статус) — null с записью в лог. */
function toLink(db: DatabaseSync, row: Row): DocLink | null {
  try {
    const variant = DocVariantSchema.parse(JSON.parse(String(row.variant)));
    const error = String(row.error ?? "");
    return DocLinkSchema.parse({
      ...row,
      variant,
      error: error === "" ? null : error,
      author_name: whoName(db, String(row.author)),
    });
  } catch (e) {
    console.error(`связь документа №${String(row.id)} не читается, пропущена — ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

function toLinks(db: DatabaseSync, rows: Row[]): DocLink[] {
  const out: DocLink[] = [];
  for (const row of rows) {
    const link = toLink(db, row);
    if (link) out.push(link);
  }
  return out;
}

/** Проверка полной связи схемой до записи (author_name — вычисляемое, для проверки подставляется подпись). */
function validate(link: Omit<DocLink, "author_name">): void {
  const res = DocLinkSchema.safeParse({ ...link, author_name: link.author });
  if (!res.success) throw badLink(res.error);
}

function requireOwnPage(db: DatabaseSync, projectId: number, pageId: number): void {
  const row = db.prepare("SELECT project_id FROM kb_pages WHERE id = ?").get(pageId);
  if (!row || Number(row.project_id) !== projectId) throw new BoardError("not_found", `Страница ${pageId} не найдена`);
}

function requireOwnPlan(db: DatabaseSync, projectId: number, planId: number | null): void {
  if (planId === null) return;
  const row = db.prepare("SELECT project_id FROM plans WHERE id = ?").get(planId);
  if (!row || Number(row.project_id) !== projectId) throw new BoardError("bad_request", `План ${planId} не найден в проекте`);
}

export function insertDocLink(db: DatabaseSync, data: NewDocLink): DocLink {
  return withTx(db, () => {
    requireOwnPage(db, data.project_id, data.page_id);
    const planId = data.plan_id ?? null;
    requireOwnPlan(db, data.project_id, planId);
    const now = nowSecond();
    // id до вставки неизвестен: черновой ключ проверяется схемой, настоящий `link-<id>` ставится после INSERT
    const draft = {
      id: 1,
      project_id: data.project_id,
      page_id: data.page_id,
      anchor: data.anchor ?? pendingAnchorKey(1),
      kind: data.kind,
      status: data.status,
      plan_id: planId,
      task_id: data.task_id ?? null,
      author: data.author,
      excerpt: data.excerpt,
      variant: data.variant,
      error: data.error ?? null,
      created: now,
      updated: now,
    };
    validate(draft);
    const res = db
      .prepare(
        `INSERT INTO doc_links (project_id, page_id, anchor, kind, status, plan_id, task_id, author, excerpt, variant, error, created, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        draft.project_id,
        draft.page_id,
        draft.anchor,
        draft.kind,
        draft.status,
        draft.plan_id,
        draft.task_id,
        draft.author,
        draft.excerpt,
        JSON.stringify(draft.variant),
        draft.error ?? "",
        now,
        now,
      );
    const id = Number(res.lastInsertRowid);
    if (data.anchor === undefined) {
      db.prepare("UPDATE doc_links SET anchor = ? WHERE id = ? AND project_id = ?").run(pendingAnchorKey(id), id, data.project_id);
    }
    return getDocLink(db, data.project_id, id);
  });
}

/** Связь проекта; чужая, несуществующая или битая — not_found. */
export function getDocLink(db: DatabaseSync, projectId: number, id: number): DocLink {
  const row = db.prepare("SELECT * FROM doc_links WHERE id = ? AND project_id = ?").get(id, projectId);
  const link = row ? toLink(db, row) : null;
  if (!link) throw new BoardError("not_found", `Связь ${id} не найдена`);
  return link;
}

export function updateDocLink(db: DatabaseSync, projectId: number, id: number, patch: DocLinkPatch): DocLink {
  return withTx(db, () => {
    const cur = getDocLink(db, projectId, id);
    const { author_name: _name, ...base } = cur;
    const next = { ...base, ...patch, updated: nowSecond() };
    validate(next);
    requireOwnPlan(db, projectId, next.plan_id);
    db.prepare(
      `UPDATE doc_links SET anchor = ?, status = ?, plan_id = ?, task_id = ?, excerpt = ?, variant = ?, error = ?, updated = ?
       WHERE id = ? AND project_id = ?`,
    ).run(
      next.anchor,
      next.status,
      next.plan_id,
      next.task_id,
      next.excerpt,
      JSON.stringify(next.variant),
      next.error ?? "",
      next.updated,
      id,
      projectId,
    );
    return getDocLink(db, projectId, id);
  });
}

/** Связи страницы проекта по id. */
export function listPageLinks(db: DatabaseSync, projectId: number, pageId: number): DocLink[] {
  const rows = db.prepare("SELECT * FROM doc_links WHERE project_id = ? AND page_id = ? ORDER BY id").all(projectId, pageId);
  return toLinks(db, rows);
}

/** Связь, которую ведёт план (первая по id); план без связи — undefined. */
export function findLinkByPlan(db: DatabaseSync, planId: number): DocLink | undefined {
  const rows = db.prepare("SELECT * FROM doc_links WHERE plan_id = ? ORDER BY id").all(planId);
  return toLinks(db, rows)[0];
}

/** Связи в статусах `statuses` (по всем проектам или в одном), по id по возрастанию. */
export function listLinksByStatus(db: DatabaseSync, statuses: DocLinkStatus[], projectId?: number): DocLink[] {
  const list = statuses.filter((s) => DocLinkStatusSchema.safeParse(s).success);
  if (list.length === 0) return [];
  const marks = list.map(() => "?").join(", ");
  const sql =
    projectId === undefined
      ? `SELECT * FROM doc_links WHERE status IN (${marks}) ORDER BY id`
      : `SELECT * FROM doc_links WHERE project_id = ? AND status IN (${marks}) ORDER BY id`;
  const rows = projectId === undefined ? db.prepare(sql).all(...list) : db.prepare(sql).all(projectId, ...list);
  return toLinks(db, rows);
}

/**
 * Связи страницы проекта в `queued` → `failed` с текстом (документ ушёл в корзину — очередь их не запускает).
 * `planning` и прочие статусы не трогаются; чужой проект не задевается. Возвращает изменённые связи.
 */
export function failQueuedPageLinks(db: DatabaseSync, projectId: number, pageId: number, error: string): DocLink[] {
  return withTx(db, () => {
    const rows = db
      .prepare("SELECT id FROM doc_links WHERE project_id = ? AND page_id = ? AND status = 'queued' ORDER BY id")
      .all(projectId, pageId);
    return rows.map((r) => updateDocLink(db, projectId, Number(r.id), { status: "failed", error }));
  });
}

function taskSnapshot(db: DatabaseSync, projectId: number, taskId: string | null): DocLinkTask | null {
  if (taskId === null) return null;
  const row = db.prepare("SELECT id, title, status, owner FROM tasks WHERE project_id = ? AND id = ?").get(projectId, taskId);
  if (!row) return null;
  const res = DocLinkTaskSchema.safeParse({ ...row, owner: row.owner ?? null });
  return res.success ? res.data : null;
}

/** Поля документа: связи страницы и снимок задачи каждой связи (нет задачи — null). */
export function docMargin(db: DatabaseSync, projectId: number, pageId: number): DocMargin {
  return {
    links: listPageLinks(db, projectId, pageId).map((link) => ({ ...link, task: taskSnapshot(db, projectId, link.task_id) })),
  };
}
