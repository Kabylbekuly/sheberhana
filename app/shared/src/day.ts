import { z } from "zod";
import { DateTimeSchema, TaskIdSchema } from "./task.ts";

/** Дата дня «YYYY-MM-DD», только существующая (2026-02-30 — нет). */
export const DayDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "ожидается дата YYYY-MM-DD")
  .refine((s) => {
    const [y, m, d] = s.split("-").map(Number) as [number, number, number];
    const t = new Date(Date.UTC(y, m - 1, d));
    return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
  }, "такой даты нет");

/** Сколько дней отдаёт список по умолчанию и не больше какого числа. */
export const DAY_LIST_DEFAULT = 30;
export const DAY_LIST_MAX = 365;

export const DayTaskSchema = z.object({
  id: TaskIdSchema,
  title: z.string(),
  area: z.string(),
  owner: z.string().optional(),
});
export type DayTask = z.infer<typeof DayTaskSchema>;

/** Закрыта за день; merged — влита ли на сейчас. */
export const DayDoneTaskSchema = DayTaskSchema.extend({
  time: DateTimeSchema,
  merged: z.boolean(),
});
export type DayDoneTask = z.infer<typeof DayDoneTaskSchema>;

/** Задача с событием дня (последним за день, если их несколько). */
export const DayEventTaskSchema = DayTaskSchema.extend({ time: DateTimeSchema });
export type DayEventTask = z.infer<typeof DayEventTaskSchema>;

/** Возврат при слиянии: reason — текст причины. */
export const DayBouncedTaskSchema = DayEventTaskSchema.extend({ reason: z.string() });
export type DayBouncedTask = z.infer<typeof DayBouncedTaskSchema>;

export const DayHoldKindSchema = z.enum(["hold", "hold_owner", "hold_auto"]);
export type DayHoldKind = z.infer<typeof DayHoldKindSchema>;

/** Пауза за день: kind — кто поставил (агент, владелец, сервис). */
export const DayHeldTaskSchema = DayEventTaskSchema.extend({
  reason: z.string(),
  kind: DayHoldKindSchema,
});
export type DayHeldTask = z.infer<typeof DayHeldTaskSchema>;

const Count = z.number().int().min(0);

export const DayUsageRowSchema = z.object({
  key: z.string(),
  tokens: Count,
  cost_usd: z.number().min(0),
  runs: Count,
});
export type DayUsageRow = z.infer<typeof DayUsageRowSchema>;

/** Расход по запускам, начатым в этот день; токены — вход + выход + кэш. */
export const DayUsageSchema = z.object({
  tokens: Count,
  cost_usd: z.number().min(0),
  runs: Count,
  by_agent: z.array(DayUsageRowSchema),
  by_model: z.array(DayUsageRowSchema),
});
export type DayUsage = z.infer<typeof DayUsageSchema>;

export const DayBlockedTaskSchema = DayTaskSchema.extend({ reason: z.string() });
export type DayBlockedTask = z.infer<typeof DayBlockedTaskSchema>;

export const DayWaitingTaskSchema = DayTaskSchema.extend({
  reason: z.string(),
  kind: DayHoldKindSchema.nullable(),
});
export type DayWaitingTask = z.infer<typeof DayWaitingTaskSchema>;

/** План на сегодня: ready — в порядке, в котором их возьмёт исполнитель. */
export const DayPlanSchema = z.object({
  in_work: z.array(DayTaskSchema),
  in_review: z.array(DayTaskSchema),
  ready: z.array(DayTaskSchema),
  blocked: z.array(DayBlockedTaskSchema),
  waiting_owner: z.array(DayWaitingTaskSchema),
});
export type DayPlan = z.infer<typeof DayPlanSchema>;

export const DayReportSchema = z.object({
  date: DayDateSchema,
  done: z.array(DayDoneTaskSchema),
  merged: z.array(DayEventTaskSchema),
  bounced: z.array(DayBouncedTaskSchema),
  held: z.array(DayHeldTaskSchema),
  created: z.array(DayEventTaskSchema),
  usage: DayUsageSchema,
  /** null — день не сегодняшний. */
  plan: DayPlanSchema.nullable(),
});
export type DayReport = z.infer<typeof DayReportSchema>;

export const DayListItemSchema = z.object({
  date: DayDateSchema,
  done: Count,
  merged: Count,
  cost_usd: z.number().min(0),
});
export type DayListItem = z.infer<typeof DayListItemSchema>;

export const DayListSchema = z.array(DayListItemSchema);
export type DayList = z.infer<typeof DayListSchema>;

export const DayListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(DAY_LIST_MAX).default(DAY_LIST_DEFAULT),
});
export type DayListQuery = z.infer<typeof DayListQuerySchema>;

/** Итоги дня по всем проектам: суммы по отчётам проектов. */
export const AllDayTotalsSchema = z.object({
  done: Count,
  merged: Count,
  bounced: Count,
  usage: DayUsageSchema,
});
export type AllDayTotals = z.infer<typeof AllDayTotalsSchema>;

/** Отчёт дня одного проекта внутри общего отчёта; задачи проекта — в report. */
export const AllDayProjectSchema = z.object({
  project_id: z.number().int().positive(),
  project_name: z.string(),
  report: DayReportSchema,
});
export type AllDayProject = z.infer<typeof AllDayProjectSchema>;

/** День по всем неотключённым проектам; today — дата сегодняшняя, у отчётов есть план. */
export const AllDayReportSchema = z.object({
  date: DayDateSchema,
  today: z.boolean(),
  totals: AllDayTotalsSchema,
  projects: z.array(AllDayProjectSchema),
});
export type AllDayReport = z.infer<typeof AllDayReportSchema>;

/** День в общем списке: суммы по проектам; projects — сколько проектов с событиями. */
export const AllDayListItemSchema = DayListItemSchema.extend({ projects: Count });
export type AllDayListItem = z.infer<typeof AllDayListItemSchema>;

export const AllDayListSchema = z.array(AllDayListItemSchema);
export type AllDayList = z.infer<typeof AllDayListSchema>;
