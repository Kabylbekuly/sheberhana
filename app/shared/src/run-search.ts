import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";

/** Поиск по прошлым запускам и задачам: запрос, находка, результат. */
export const RUN_SEARCH_LIMIT_DEFAULT = 10;
export const RUN_SEARCH_LIMIT_MAX = 50;
export const RUN_SEARCH_Q_MAX = 200;
export const RUN_SEARCH_FILES_MAX = 10;

export const RunSearchKindSchema = z.enum(["run", "task"]);
export type RunSearchKind = z.infer<typeof RunSearchKindSchema>;

export const RunSearchQuerySchema = z.object({
  q: z.string().min(1).max(RUN_SEARCH_Q_MAX),
  limit: z.coerce.number().int().min(1).max(RUN_SEARCH_LIMIT_MAX).default(RUN_SEARCH_LIMIT_DEFAULT),
  kind: RunSearchKindSchema.optional(),
});
export type RunSearchQuery = z.infer<typeof RunSearchQuerySchema>;

export const RunSearchHitSchema = z.object({
  kind: RunSearchKindSchema,
  taskId: z.string().min(1).nullable(),
  runId: z.number().int().nullable(),
  title: z.string(),
  status: z.string(),
  /** Пути файлов, затронутых запуском или задачей. */
  files: z.array(z.string()).max(RUN_SEARCH_FILES_MAX),
  /** Фрагмент текста с найденным. */
  snippet: z.string(),
  /** Итог задачи одной-двумя строками. */
  outcome: z.string(),
  at: DateTimeSecSchema,
});
export type RunSearchHit = z.infer<typeof RunSearchHitSchema>;

export const RunSearchResultSchema = z.object({
  hits: z.array(RunSearchHitSchema),
  total: z.number().int().min(0),
  /** Сколько документов в индексе. */
  indexed: z.number().int().min(0),
  /** Сколько журналов ещё ждёт индексации. */
  pending: z.number().int().min(0),
});
export type RunSearchResult = z.infer<typeof RunSearchResultSchema>;
