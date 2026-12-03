import type { DatabaseSync } from "node:sqlite";
import {
  CreateKbPageSchema,
  CreateWorkDocSchema,
  KB_OWNER,
  SaveWorkDocSchema,
  WORK_DOC_INBOX_TITLE,
  WORK_DOC_VIEW,
  WorkDocListItemSchema,
  WorkDocSchema,
  docExcerpt,
  parseUserWho,
} from "@sheberhana/shared";
import type { KbPage, SaveWorkDoc, WorkDoc, WorkDocListItem } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { withTx } from "../db/tx.ts";
import { getUser, ownerName } from "../db/users.ts";
import { createPage, getLivePage, updatePage } from "../kb/pages.ts";
import type { KbAuthor } from "../kb/pages.ts";

// Рабочие документы: страницы базы знаний с kb_pages.view = 'doc' (миграция 20261205-spr-54-server-work_doc).
// Версии, корзина и конфликт правок — от kb/pages.ts; здесь только вид страницы и подписи.

/** Подпись → имя: `user:<id>` — имя человека, `owner` — имя владельца, иначе подпись как есть. */
export function whoName(db: DatabaseSync, who: string): string {
  const uid = parseUserWho(who);
  if (uid !== null) return getUser(db, uid)?.name ?? who;
  if (who === KB_OWNER) return ownerName(db);
  return who;
}

function pageView(db: DatabaseSync, id: number): string | undefined {
  const row = db.prepare("SELECT view FROM kb_pages WHERE id = ?").get(id);
  return row ? String(row.view) : undefined;
}

function toWorkDoc(db: DatabaseSync, page: KbPage): WorkDoc {
  return WorkDocSchema.parse({
    id: page.id,
    project_id: page.project_id,
    title: page.title,
    body: page.body,
    version: page.version,
    updated: page.updated,
    updated_by: page.updated_by,
    updated_by_name: whoName(db, page.updated_by),
  });
}

/** Сколько символов начала текста читать для отрывка: с запасом на якоря и разметку. */
const EXCERPT_SOURCE = 2000;

/**
 * Живые документы проекта по id: число связей, отрывок начала текста и задачи из абзацев
 * (всего, в работе, готово); битая строка пропускается с записью в лог.
 */
export function listWorkDocs(db: DatabaseSync, projectId: number): WorkDocListItem[] {
  const rows = db
    .prepare(
      `SELECT p.id, p.project_id, p.title, p.version, p.updated, p.updated_by,
              substr(p.body, 1, ${EXCERPT_SOURCE}) AS head,
              (SELECT COUNT(*) FROM doc_links l WHERE l.page_id = p.id AND l.project_id = p.project_id) AS links,
              (SELECT COUNT(DISTINCT t.id) FROM doc_links l JOIN tasks t ON t.project_id = l.project_id AND t.id = l.task_id
                WHERE l.page_id = p.id AND l.project_id = p.project_id) AS task_total,
              (SELECT COUNT(DISTINCT t.id) FROM doc_links l JOIN tasks t ON t.project_id = l.project_id AND t.id = l.task_id
                WHERE l.page_id = p.id AND l.project_id = p.project_id AND t.status IN ('work', 'review')) AS task_work,
              (SELECT COUNT(DISTINCT t.id) FROM doc_links l JOIN tasks t ON t.project_id = l.project_id AND t.id = l.task_id
                WHERE l.page_id = p.id AND l.project_id = p.project_id AND t.status IN ('done', 'old')) AS task_done
       FROM kb_pages p
       WHERE p.project_id = ? AND p.deleted IS NULL AND p.view = ?
       ORDER BY p.id`,
    )
    .all(projectId, WORK_DOC_VIEW);
  const out: WorkDocListItem[] = [];
  for (const row of rows) {
    try {
      const { head, task_total, task_work, task_done, ...rest } = row;
      out.push(
        WorkDocListItemSchema.parse({
          ...rest,
          links: Number(row.links),
          excerpt: docExcerpt(String(head ?? "")),
          tasks: { total: Number(task_total), work: Number(task_work), done: Number(task_done) },
          updated_by_name: whoName(db, String(row.updated_by)),
        }),
      );
    } catch (e) {
      console.error(`рабочий документ №${String(row.id)} не читается, пропущен — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

/** Живой документ проекта; обычная страница, чужая, несуществующая или в корзине — not_found. */
export function getWorkDoc(db: DatabaseSync, projectId: number, id: number): WorkDoc {
  const page = getLivePage(db, projectId, id);
  if (pageView(db, id) !== WORK_DOC_VIEW) throw new BoardError("not_found", `Документ ${id} не найден`);
  return toWorkDoc(db, page);
}

/** Новый документ: страница базы знаний в корне и вид `doc` — в одной транзакции. */
export function createWorkDoc(db: DatabaseSync, projectId: number, title: string, author: KbAuthor): WorkDoc {
  const parsed = CreateWorkDocSchema.safeParse({ title });
  if (!parsed.success) throw new BoardError("bad_request", "Название документа: от 1 символа, без лишней длины");
  return withTx(db, () => {
    const page = createPage(db, projectId, CreateKbPageSchema.parse({ title: parsed.data.title }), author);
    db.prepare("UPDATE kb_pages SET view = ? WHERE id = ? AND project_id = ?").run(WORK_DOC_VIEW, page.id, projectId);
    return toWorkDoc(db, page);
  });
}

/** Нет ни одного живого документа — создаёт «Входящие» от владельца и возвращает их; иначе null. */
export function ensureInbox(db: DatabaseSync, projectId: number): WorkDoc | null {
  return withTx(db, () => {
    const any = db
      .prepare("SELECT 1 FROM kb_pages WHERE project_id = ? AND deleted IS NULL AND view = ? LIMIT 1")
      .get(projectId, WORK_DOC_VIEW);
    if (any) return null;
    return createWorkDoc(db, projectId, WORK_DOC_INBOX_TITLE, { name: KB_OWNER, kind: "owner" });
  });
}

/** Сохранение текста (и названия) документа; `base_version` не совпала с текущей — conflict. */
export function saveWorkDoc(
  db: DatabaseSync,
  projectId: number,
  id: number,
  data: SaveWorkDoc,
  author: KbAuthor,
): WorkDoc {
  const parsed = SaveWorkDocSchema.safeParse(data);
  if (!parsed.success) throw new BoardError("bad_request", "Некорректное сохранение документа");
  const save = parsed.data;
  return withTx(db, () => {
    getWorkDoc(db, projectId, id);
    const page = updatePage(
      db,
      projectId,
      id,
      { body: save.body, base_version: save.base_version, ...(save.title !== undefined ? { title: save.title } : {}) },
      author,
    );
    return toWorkDoc(db, page);
  });
}
