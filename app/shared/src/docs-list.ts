import { z } from "zod";
import { KB_TITLE_MAX, KbPageKindSchema } from "./kb.ts";
import { DateTimeSecSchema } from "./run.ts";
import { WORK_DOC_PREVIEW_MAX } from "./work-doc.ts";

// «Документы» проекта одним списком (SPR-61, этап 4 docs/REBUILD-PLAN.md): рабочие документы (kb_pages.view = 'doc')
// и страницы базы знаний (view = 'page') вместе. Параллельная схема: WorkDocListItemSchema не расширяется,
// она уже идёт типом на сайт.

const Count = z.number().int().min(0);
const Id = z.number().int();
const WHO_MAX = 200;

/** Вид записи списка: рабочий документ или страница базы знаний. */
export const DocEntryViewSchema = z.enum(["doc", "page"]);
export type DocEntryView = z.infer<typeof DocEntryViewSchema>;

export const DocEntrySchema = z.object({
  id: Id,
  project_id: Id,
  parent_id: Id.nullable(),
  title: z.string().min(1).max(KB_TITLE_MAX),
  view: DocEntryViewSchema,
  /** Вид страницы базы знаний (у документа — как записан в kb_pages, обычно `free`). */
  kind: KbPageKindSchema,
  position: z.number().int(),
  version: z.number().int().min(1),
  updated: DateTimeSecSchema,
  /** Подпись автора правки: `owner`, `user:<id>` или имя агента. */
  updated_by: z.string().max(WHO_MAX),
  updated_by_name: z.string().max(WHO_MAX),
  /** Начало текста без разметки (`docExcerpt`). */
  excerpt: z.string().max(WORK_DOC_PREVIEW_MAX).default(""),
  /** Сколько связей «абзац ↔ задача» у страницы. */
  links: Count,
  /** Задачи из абзацев: всего, в работе (work, review), готово (done, old). */
  tasks: z.object({ total: Count, work: Count, done: Count }).default({ total: 0, work: 0, done: 0 }),
});
export type DocEntry = z.infer<typeof DocEntrySchema>;
