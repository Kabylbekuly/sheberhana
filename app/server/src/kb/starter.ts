import type { DatabaseSync } from "node:sqlite";
import { KB_STARTER_PAGES, kbStarterBody } from "@sheberhana/shared";
import type { KbPage } from "@sheberhana/shared";
import { listPages } from "../db/kb.ts";
import { withTx } from "../db/tx.ts";
import { createPage } from "./pages.ts";
import type { KbAuthor } from "./pages.ts";

/**
 * Создаёт стартовые страницы с подсказками — по одной на каждый вид из KB_STARTER_PAGES,
 * если живой страницы такого вида ещё нет. Возвращает созданные; повторный вызов ничего не дублирует.
 */
export function ensureStarterPages(db: DatabaseSync, projectId: number, author: KbAuthor): KbPage[] {
  return withTx(db, () => {
    const have = new Set(listPages(db, projectId, { deleted: false }).map((p) => p.kind));
    const created: KbPage[] = [];
    for (const s of KB_STARTER_PAGES) {
      if (have.has(s.kind)) continue;
      created.push(createPage(db, projectId, { title: s.title, kind: s.kind, body: kbStarterBody(s.hint) }, author));
      have.add(s.kind);
    }
    return created;
  });
}
