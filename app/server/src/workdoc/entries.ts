import type { DatabaseSync } from "node:sqlite";
import { DocEntrySchema, docExcerpt } from "@sheberhana/shared";
import type { DocEntry } from "@sheberhana/shared";
import { whoName } from "./store.ts";

// «Документы» проекта одним списком (SPR-61): все живые страницы kb_pages обоих видов —
// рабочие документы (view = 'doc') и страницы базы знаний (view = 'page').

/** Сколько символов начала текста читать для отрывка: с запасом на якоря и разметку (как в store.ts). */
const EXCERPT_SOURCE = 2000;

/**
 * Живые страницы проекта обоих видов по id: вид, kind, отрывок, число связей и задачи из абзацев
 * (всего, в работе, готово); корзина и чужие проекты не попадают, битая строка пропускается с записью в лог.
 */
export function listDocEntries(db: DatabaseSync, projectId: number): DocEntry[] {
  const rows = db
    .prepare(
      `SELECT p.id, p.project_id, p.parent_id, p.title, p.view, p.kind, p.position, p.version, p.updated, p.updated_by,
              substr(p.body, 1, ${EXCERPT_SOURCE}) AS head,
              (SELECT COUNT(*) FROM doc_links l WHERE l.page_id = p.id AND l.project_id = p.project_id) AS links,
              (SELECT COUNT(DISTINCT t.id) FROM doc_links l JOIN tasks t ON t.project_id = l.project_id AND t.id = l.task_id
                WHERE l.page_id = p.id AND l.project_id = p.project_id) AS task_total,
              (SELECT COUNT(DISTINCT t.id) FROM doc_links l JOIN tasks t ON t.project_id = l.project_id AND t.id = l.task_id
                WHERE l.page_id = p.id AND l.project_id = p.project_id AND t.status IN ('work', 'review')) AS task_work,
              (SELECT COUNT(DISTINCT t.id) FROM doc_links l JOIN tasks t ON t.project_id = l.project_id AND t.id = l.task_id
                WHERE l.page_id = p.id AND l.project_id = p.project_id AND t.status IN ('done', 'old')) AS task_done
       FROM kb_pages p
       WHERE p.project_id = ? AND p.deleted IS NULL
       ORDER BY p.id`,
    )
    .all(projectId);
  const out: DocEntry[] = [];
  for (const row of rows) {
    try {
      const { head, task_total, task_work, task_done, ...rest } = row;
      out.push(
        DocEntrySchema.parse({
          ...rest,
          links: Number(row.links),
          excerpt: docExcerpt(String(head ?? "")),
          tasks: { total: Number(task_total), work: Number(task_work), done: Number(task_done) },
          updated_by_name: whoName(db, String(row.updated_by)),
        }),
      );
    } catch (e) {
      console.error(`страница №${String(row.id)} не читается, пропущена из списка документов — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}
