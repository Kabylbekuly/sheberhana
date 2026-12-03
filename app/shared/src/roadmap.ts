import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";
import { TaskIdSchema } from "./task.ts";

// Дорожная карта проекта: версия → веха → задача. Версия закрывается релизом: тег v<key> и список изменений.

export const RoadmapKindSchema = z.enum(["version", "milestone"]);
export type RoadmapKind = z.infer<typeof RoadmapKindSchema>;

export const RoadmapStatusSchema = z.enum(["planned", "active", "released"]);
export type RoadmapStatus = z.infer<typeof RoadmapStatusSchema>;

export const ROADMAP_TITLE_MAX = 200;
export const ROADMAP_GOAL_MAX = 4000;
export const ROADMAP_DONE_WHEN_MAX = 50;
export const ROADMAP_IMPORT_MAX = 1_000_000;

/** Ключ версии идёт в имя тега `v<key>`: только буквы, цифры, точка, дефис, подчёркивание. */
export const RoadmapKeySchema = z
  .string()
  .max(40)
  .regex(/^(?:[0-9A-Za-z][0-9A-Za-z._-]*)?$/, "только латинские буквы, цифры, «.», «-», «_», начало — буква или цифра")
  // git не примет такой тег: проверяем сразу, а не на релизе
  .refine((k) => !k.includes("..") && !k.endsWith(".") && !k.endsWith(".lock"), "без «..», без «.» и «.lock» в конце");

export const RoadmapDueSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "дата YYYY-MM-DD");

export const RoadmapDoneItemSchema = z.object({
  text: z.string().trim().min(1).max(1000),
  done: z.boolean().default(false),
});
export type RoadmapDoneItem = z.infer<typeof RoadmapDoneItemSchema>;

export const RoadmapDoneWhenSchema = z.array(RoadmapDoneItemSchema).max(ROADMAP_DONE_WHEN_MAX);

export const RoadmapItemSchema = z.object({
  id: z.number().int().positive(),
  project_id: z.number().int().positive(),
  parent_id: z.number().int().positive().nullable(),
  kind: RoadmapKindSchema,
  key: z.string(),
  title: z.string(),
  goal: z.string(),
  due: RoadmapDueSchema.nullable(),
  status: RoadmapStatusSchema,
  done_when: z.array(RoadmapDoneItemSchema),
  position: z.number().int(),
  tag: z.string().nullable(),
  released_at: DateTimeSecSchema.nullable(),
  changelog: z.string(),
  created: DateTimeSecSchema,
  updated: DateTimeSecSchema,
});
export type RoadmapItem = z.infer<typeof RoadmapItemSchema>;

/** Подсчёт по версии или вехе; у версии — вместе с задачами её вех. */
export const RoadmapStatsSchema = z.object({
  /** задач всего (кроме архивных) */
  total: z.number().int().min(0),
  /** в статусе done */
  done: z.number().int().min(0),
  /** влиты в основную ветку */
  merged: z.number().int().min(0),
  /** в работе или на проверке */
  in_work: z.number().int().min(0),
  /** расход $ — сумма cost задач, включая архивные */
  cost: z.number().min(0),
  first_merged: z.string().nullable(),
  last_merged: z.string().nullable(),
});
export type RoadmapStats = z.infer<typeof RoadmapStatsSchema>;

export const RoadmapMilestoneNodeSchema = RoadmapItemSchema.extend({
  stats: RoadmapStatsSchema,
  tasks: z.array(TaskIdSchema),
});
export type RoadmapMilestoneNode = z.infer<typeof RoadmapMilestoneNodeSchema>;

export const RoadmapVersionNodeSchema = RoadmapMilestoneNodeSchema.extend({
  milestones: z.array(RoadmapMilestoneNodeSchema),
});
export type RoadmapVersionNode = z.infer<typeof RoadmapVersionNodeSchema>;

export const RoadmapTreeSchema = z.object({
  versions: z.array(RoadmapVersionNodeSchema),
  /** задачи проекта (кроме архивных) вне карты */
  unplanned: z.number().int().min(0),
});
export type RoadmapTree = z.infer<typeof RoadmapTreeSchema>;

export const CreateRoadmapItemSchema = z
  .object({
    kind: RoadmapKindSchema,
    parent_id: z.number().int().positive().nullable().optional(),
    key: RoadmapKeySchema.optional(),
    title: z.string().trim().min(1).max(ROADMAP_TITLE_MAX),
    goal: z.string().max(ROADMAP_GOAL_MAX).optional(),
    due: RoadmapDueSchema.nullable().optional(),
    status: z.enum(["planned", "active"]).optional(),
    done_when: RoadmapDoneWhenSchema.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.kind === "version" && !v.key) ctx.addIssue({ code: "custom", path: ["key"], message: "у версии нужен ключ, например 0.6" });
    if (v.kind === "version" && v.parent_id != null)
      ctx.addIssue({ code: "custom", path: ["parent_id"], message: "версия лежит в корне карты" });
    if (v.kind === "milestone" && v.parent_id == null)
      ctx.addIssue({ code: "custom", path: ["parent_id"], message: "веха лежит внутри версии" });
  });
export type CreateRoadmapItem = z.infer<typeof CreateRoadmapItemSchema>;

export const UpdateRoadmapItemSchema = z
  .object({
    key: RoadmapKeySchema.optional(),
    title: z.string().trim().min(1).max(ROADMAP_TITLE_MAX).optional(),
    goal: z.string().max(ROADMAP_GOAL_MAX).optional(),
    due: RoadmapDueSchema.nullable().optional(),
    /** released у версии ставит только релиз */
    status: RoadmapStatusSchema.optional(),
    done_when: RoadmapDoneWhenSchema.optional(),
  })
  .strict();
export type UpdateRoadmapItem = z.infer<typeof UpdateRoadmapItemSchema>;

/** Порядок соседей: все версии карты или все вехи одной версии, в нужном порядке. */
export const RoadmapOrderSchema = z
  .object({
    parent_id: z.number().int().positive().nullable(),
    ids: z.array(z.number().int().positive()).max(1000),
  })
  .strict();
export type RoadmapOrder = z.infer<typeof RoadmapOrderSchema>;

/** Набор задач версии или вехи целиком: прежние связи элемента заменяются. */
export const RoadmapTasksSchema = z.object({ tasks: z.array(TaskIdSchema).max(1000) }).strict();
export type RoadmapTasks = z.infer<typeof RoadmapTasksSchema>;

export const TaskRoadmapSchema = z.object({
  /** версия или веха, где лежит задача */
  item: RoadmapItemSchema.nullable(),
  /** версия: сам item или его родитель */
  version: RoadmapItemSchema.nullable(),
});
export type TaskRoadmap = z.infer<typeof TaskRoadmapSchema>;

export const RoadmapReleaseSchema = z.object({ force: z.boolean().optional() }).strict();
export type RoadmapRelease = z.infer<typeof RoadmapReleaseSchema>;

export const RoadmapImportSchema = z.object({ markdown: z.string().max(ROADMAP_IMPORT_MAX) }).strict();
export type RoadmapImport = z.infer<typeof RoadmapImportSchema>;

export const RoadmapImportResultSchema = z.object({
  created: z.array(z.string()),
  updated: z.array(z.string()),
});
export type RoadmapImportResult = z.infer<typeof RoadmapImportResultSchema>;

// ---------- разбор ROADMAP.md ----------

export interface ParsedRoadmapVersion {
  key: string;
  title: string;
  goal: string;
  done_when: string[];
}

/** Разобранная версия перед записью: те же пределы, что у создания и правки (ключ, тема, описание, «Готово, когда»). */
export const ImportedRoadmapVersionSchema = z.object({
  key: RoadmapKeySchema.min(1),
  title: z.string().trim().min(1).max(ROADMAP_TITLE_MAX),
  goal: z.string().max(ROADMAP_GOAL_MAX),
  done_when: z.array(RoadmapDoneItemSchema.shape.text).max(ROADMAP_DONE_WHEN_MAX),
});

// Применяется к строке без хвостовых пробелов: хвост берётся жадно, без `.*?` перед `\s*$` — иначе квадратичный откат.
const VERSION_RE = /^###\s+v(\d+(?:\.\d+)*)\s+«([^»]+)»(?:\s+[—–-]\s+(.*))?$/;
const DONE_RE = /^\s*-\s+Готово,\s+когда:\s*(.*)$/;

/**
 * Версии из текста вида `docs/ROADMAP.md`: заголовок `### vX.Y «Тема» — описание`, пункт `- Готово, когда: a; b; c`
 * (продолжение пункта — строки с отступом). Пункты «Готово, когда» режутся по «;». Повтор ключа — берётся первый.
 */
export function parseRoadmapMarkdown(markdown: string): ParsedRoadmapVersion[] {
  const out: ParsedRoadmapVersion[] = [];
  const seen = new Set<string>();
  let cur: ParsedRoadmapVersion | null = null;
  let done: string[] | null = null;
  const flush = () => {
    if (cur && done) {
      cur.done_when.push(
        ...done
          .join(" ")
          .split(";")
          .map((s) => s.trim().replace(/\.$/, "").trim())
          .filter((s) => s !== ""),
      );
    }
    done = null;
  };
  for (const line of markdown.split(/\r?\n/)) {
    const v = line.startsWith("###") ? VERSION_RE.exec(line.trimEnd()) : null;
    if (v) {
      flush();
      const key = v[1]!;
      cur = seen.has(key) ? null : { key, title: v[2]!.trim(), goal: (v[3] ?? "").trim(), done_when: [] };
      if (cur) {
        seen.add(key);
        out.push(cur);
      }
      continue;
    }
    if (/^#{1,6}\s/.test(line)) {
      flush();
      cur = null;
      continue;
    }
    if (!cur) continue;
    const d = DONE_RE.exec(line);
    if (d) {
      flush();
      done = [d[1]!.trim()];
      continue;
    }
    if (done) {
      if (line.trim() !== "" && /^\s/.test(line) && !/^\s*-\s/.test(line)) done.push(line.trim());
      else flush();
    }
  }
  flush();
  return out;
}
