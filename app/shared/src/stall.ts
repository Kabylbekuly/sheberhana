import { z } from "zod";

/** Снимок остановки службы: что делали запросы, запросы к БД, слоты проверок, исполнители. */
export const STALL_QUERIES_KEEP = 30;
export const STALL_CASES_KEEP = 200;

const SlotStatSchema = z.object({
  running: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
  limit: z.number().int().nonnegative(),
});

export const StallSnapshotSchema = z.object({
  active_requests: z.array(
    z.object({ method: z.string(), route: z.string(), running_ms: z.number().nonnegative() }),
  ),
  recent_handlers: z.array(
    z.object({ method: z.string(), route: z.string(), ms: z.number().nonnegative() }),
  ),
  queries: z.array(
    z.object({ sql: z.string().max(200), ms: z.number().nonnegative(), at: z.number().int().nonnegative() }),
  ),
  checks: z.object({ full: SlotStatSchema, fast: SlotStatSchema }),
  runners: z.array(
    z.object({
      project_id: z.number().int().nonnegative(),
      name: z.string(),
      task_id: z.string().nullable(),
      idle: z.boolean(),
    }),
  ),
});
export type StallSnapshot = z.infer<typeof StallSnapshotSchema>;

export const StallCaseSchema = z.object({
  id: z.number().int().nonnegative(),
  /** Мс эпохи. */
  at: z.number().int().nonnegative(),
  ms: z.number().nonnegative(),
  snapshot: StallSnapshotSchema,
  cause: z.string(),
});
export type StallCase = z.infer<typeof StallCaseSchema>;
