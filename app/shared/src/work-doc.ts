import { z } from "zod";
import { KB_BODY_MAX, KB_TITLE_MAX } from "./kb.ts";
import { DateTimeSecSchema } from "./run.ts";
import { PrioritySchema, TaskIdSchema, TaskStatusSchema } from "./task.ts";

// Рабочий документ (docs/WORK-DOC.md, SPR-54-EPIC-WORK_DOC): страница базы знаний с видом `doc`,
// в которой абзацы связываются с задачами. Связь отмечается в тексте якорем `<!--sheber:KEY-->`:
// пока задача не создана, ключ — `link-<id связи>`, потом — ID задачи.

const Count = z.number().int().min(0);
const Id = z.number().int();

// --- константы

/** Значение колонки kb_pages.view у рабочего документа. */
export const WORK_DOC_VIEW = "doc";
/** Заголовок документа по умолчанию, куда падают абзацы без документа. */
export const WORK_DOC_INBOX_TITLE = "Входящие";
/** Если план техлида даёт больше задач — план остаётся черновиком на утверждение. */
export const WORK_DOC_DRAFT_OVER = 3;
/** Предел текста абзаца, который уходит техлиду. */
export const WORK_DOC_EXCERPT_MAX = 5000;
/** Предел текста перед абзацем (контекст для ⌘K). */
export const WORK_DOC_BEFORE_MAX = 2000;
/** Сколько вариантов ⌘K предлагает техлид. */
export const WORK_DOC_VARIANTS_MAX = 3;
/** Длина ключа якоря. */
export const DOC_ANCHOR_KEY_MAX = 120;

const VARIANT_TITLE_MAX = 200;
const VARIANT_TEXT_MAX = 1000;
const AREA_MAX = 20;
const ERROR_MAX = 2000;
const WHO_MAX = 200;

// --- якоря

const ANCHOR_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Ключ якоря: ID задачи (`SPR-1-WEB-A`) или ключ связи до создания задачи (`link-12`). */
export const DocAnchorKeySchema = z.string().max(DOC_ANCHOR_KEY_MAX).regex(ANCHOR_KEY_RE);

function isAnchorKey(key: string): boolean {
  return key.length <= DOC_ANCHOR_KEY_MAX && ANCHOR_KEY_RE.test(key);
}

/** Якорь в тексте: `<!--sheber:KEY-->`. Некорректный ключ — ошибка (иначе в текст попадёт чужая разметка). */
export function docAnchor(key: string): string {
  if (!isAnchorKey(key)) throw new Error(`некорректный ключ якоря: ${JSON.stringify(key)}`);
  return `<!--sheber:${key}-->`;
}

/** Ключ якоря связи, у которой задачи ещё нет. */
export function pendingAnchorKey(linkId: number): string {
  return `link-${linkId}`;
}

/** id связи из ключа `link-<id>`; другой ключ — null. */
export function parsePendingAnchorKey(key: string): number | null {
  const m = /^link-([1-9]\d*)$/.exec(key);
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) ? id : null;
}

export interface DocAnchor {
  key: string;
  /** Начало `<!--` в тексте. */
  start: number;
  /** Позиция сразу после `-->`. */
  end: number;
}

// Без переводов строк и `<` внутри: незакрытый или битый `<!--sheber:` не съедает остаток строки со следующим якорем.
const ANCHOR_RE = /<!--sheber:([^\n<]*?)-->/g;

/** Якоря в тексте по порядку; пустые и некорректные ключи пропускаются, прочие комментарии не трогаются. */
export function parseDocAnchors(body: string): DocAnchor[] {
  const out: DocAnchor[] = [];
  for (const m of body.matchAll(ANCHOR_RE)) {
    const key = m[1];
    if (!isAnchorKey(key)) continue;
    out.push({ key, start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** Текст без якорей `sheber:`; пробелы и табы прямо перед якорем убираются вместе с ним. */
export function stripDocAnchors(body: string): string {
  return body.replace(/[ \t]*<!--sheber:([^\n<]*?)-->/g, (all: string, key: string) => (isAnchorKey(key) ? "" : all));
}

// --- документ

export const WorkDocSchema = z.object({
  id: Id,
  project_id: Id,
  title: z.string().min(1).max(KB_TITLE_MAX),
  body: z.string().max(KB_BODY_MAX),
  version: z.number().int().min(1),
  updated: DateTimeSecSchema,
  /** Подпись автора правки: `owner`, `user:<id>` или имя агента. */
  updated_by: z.string().max(WHO_MAX),
  updated_by_name: z.string().max(WHO_MAX),
});
export type WorkDoc = z.infer<typeof WorkDocSchema>;

/** Длина отрывка текста в списке документов (символов). */
export const WORK_DOC_PREVIEW_MAX = 240;

/** Начало текста для списка: без якорей и разметки Markdown, в одну строку, до `max` символов (по кодовым точкам). */
export function docExcerpt(body: string, max: number = WORK_DOC_PREVIEW_MAX): string {
  const plain = stripDocAnchors(body)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(plain);
  return chars.length <= max ? plain : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

export const WorkDocListItemSchema = WorkDocSchema.omit({ body: true }).extend({
  /** Сколько связей «абзац ↔ задача» у документа. */
  links: Count,
  /** Начало текста без разметки — для карточки в списке (`docExcerpt`). */
  excerpt: z.string().max(WORK_DOC_PREVIEW_MAX).default(""),
  /** Задачи из абзацев документа: всего, в работе (work, review), готово (done, old). */
  tasks: z.object({ total: Count, work: Count, done: Count }).default({ total: 0, work: 0, done: 0 }),
});
export type WorkDocListItem = z.infer<typeof WorkDocListItemSchema>;

const WorkDocTitleSchema = z.string().trim().min(1).max(KB_TITLE_MAX);

export const CreateWorkDocSchema = z.strictObject({ title: WorkDocTitleSchema });
export type CreateWorkDoc = z.infer<typeof CreateWorkDocSchema>;

export const SaveWorkDocSchema = z.strictObject({
  body: z.string().max(KB_BODY_MAX),
  /** Версия, от которой правили; не совпала с текущей — конфликт. */
  base_version: z.number().int().min(1),
  title: WorkDocTitleSchema.optional(),
});
export type SaveWorkDoc = z.infer<typeof SaveWorkDocSchema>;

// --- связи абзацев с задачами

/** task — абзац породил новую задачу (план техлида); append — абзац дописан к существующей задаче. */
export const DocLinkKindSchema = z.enum(["task", "append"]);
export type DocLinkKind = z.infer<typeof DocLinkKindSchema>;

export const DocLinkStatusSchema = z.enum(["queued", "planning", "created", "draft", "failed"]);
export type DocLinkStatus = z.infer<typeof DocLinkStatusSchema>;

/** task — сделать задачей, clarify — сначала уточнить, append — дописать к существующей задаче. */
export const DocVariantKindSchema = z.enum(["task", "clarify", "append"]);
export type DocVariantKind = z.infer<typeof DocVariantKindSchema>;

export const DocVariantSchema = z
  .object({
    kind: DocVariantKindSchema,
    title: z.string().min(1).max(VARIANT_TITLE_MAX),
    summary: z.string().max(VARIANT_TEXT_MAX),
    area: z.string().max(AREA_MAX).regex(/^[A-Z]+$/).optional(),
    priority: PrioritySchema.optional(),
    estimate_min: z.number().int().min(1).max(600).optional(),
    /** Сколько задач выйдет из варианта. */
    tasks: z.number().int().min(1).max(20).optional(),
    question: z.string().max(VARIANT_TEXT_MAX).optional(),
    task_id: TaskIdSchema.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "append" && v.task_id === undefined) {
      ctx.addIssue({ code: "custom", path: ["task_id"], message: "вариант append требует task_id" });
    }
    if (v.kind === "clarify" && (v.question === undefined || v.question.trim() === "")) {
      ctx.addIssue({ code: "custom", path: ["question"], message: "вариант clarify требует question" });
    }
  });
export type DocVariant = z.infer<typeof DocVariantSchema>;

export const DocLinkSchema = z.object({
  id: Id,
  project_id: Id,
  page_id: Id,
  /** Ключ якоря в тексте документа. */
  anchor: DocAnchorKeySchema,
  kind: DocLinkKindSchema,
  status: DocLinkStatusSchema,
  plan_id: Id.nullable(),
  task_id: z.string().max(DOC_ANCHOR_KEY_MAX).nullable(),
  /** Подпись автора: `owner` или `user:<id>`. */
  author: z.string().max(WHO_MAX),
  author_name: z.string().max(WHO_MAX),
  excerpt: z.string().max(WORK_DOC_EXCERPT_MAX),
  variant: DocVariantSchema,
  error: z.string().max(ERROR_MAX).nullable(),
  created: DateTimeSecSchema,
  updated: DateTimeSecSchema,
});
export type DocLink = z.infer<typeof DocLinkSchema>;

export const DocLinkTaskSchema = z.object({
  id: z.string().max(DOC_ANCHOR_KEY_MAX),
  title: z.string().max(KB_TITLE_MAX),
  status: TaskStatusSchema,
  owner: z.string().max(WHO_MAX).nullable(),
});
export type DocLinkTask = z.infer<typeof DocLinkTaskSchema>;

export const DocMarginLinkSchema = DocLinkSchema.extend({ task: DocLinkTaskSchema.nullable() });
export type DocMarginLink = z.infer<typeof DocMarginLinkSchema>;

/** Поля документа: связи абзацев с задачами и состояние задач. */
export const DocMarginSchema = z.object({ links: z.array(DocMarginLinkSchema) });
export type DocMargin = z.infer<typeof DocMarginSchema>;

// --- ⌘K

const ExcerptSchema = z.string().trim().min(1).max(WORK_DOC_EXCERPT_MAX);

export const DocSuggestRequestSchema = z.strictObject({
  text: ExcerptSchema,
  /** Текст перед абзацем — контекст для техлида. */
  before: z.string().max(WORK_DOC_BEFORE_MAX).optional(),
});
export type DocSuggestRequest = z.infer<typeof DocSuggestRequestSchema>;

export const DocSuggestResultSchema = z.object({
  variants: z.array(DocVariantSchema).min(1).max(WORK_DOC_VARIANTS_MAX),
  run_id: Id.nullable(),
});
export type DocSuggestResult = z.infer<typeof DocSuggestResultSchema>;

export const DocChooseRequestSchema = z.strictObject({
  text: ExcerptSchema,
  variant: DocVariantSchema,
});
export type DocChooseRequest = z.infer<typeof DocChooseRequestSchema>;

export const DocChooseResultSchema = z.object({
  link: DocLinkSchema,
  /** Ключ якоря, который сайт вставит в абзац. */
  anchor: DocAnchorKeySchema,
});
export type DocChooseResult = z.infer<typeof DocChooseResultSchema>;
