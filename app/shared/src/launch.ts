import { z } from "zod";
import { TaskIdSchema, TaskStatusSchema } from "./task.ts";
import { DateTimeSecSchema } from "./run.ts";
import { RunnerSchema } from "./events.ts";

/** Запуск дня — один на весь сервис, по всем проектам. */
export const DEFAULT_LAUNCH_CONCURRENCY = 2;
export const LAUNCH_CONCURRENCY_MIN = 1;
export const LAUNCH_CONCURRENCY_MAX = 8;
export const LAUNCH_TASKS_MAX = 200;

export const LaunchConcurrencySchema = z.number().int().min(LAUNCH_CONCURRENCY_MIN).max(LAUNCH_CONCURRENCY_MAX);

/** Настройка: сколько исполнителей сервиса работает одновременно. */
export const LaunchSettingsSchema = z.object({
  concurrency: LaunchConcurrencySchema,
});
export type LaunchSettings = z.infer<typeof LaunchSettingsSchema>;

export const LaunchTaskRefSchema = z.object({
  project_id: z.number().int(),
  task_id: TaskIdSchema,
});
export type LaunchTaskRef = z.infer<typeof LaunchTaskRefSchema>;

export const StartLaunchSchema = z.object({
  tasks: z
    .array(LaunchTaskRefSchema)
    .min(1)
    .max(LAUNCH_TASKS_MAX)
    .refine((list) => new Set(list.map((t) => `${t.project_id}\u0000${t.task_id}`)).size === list.length, {
      message: "Задача отмечена дважды",
    }),
  concurrency: LaunchConcurrencySchema.optional(),
});
export type StartLaunch = z.infer<typeof StartLaunchSchema>;

export const LaunchStatusSchema = z.enum(["running", "finished", "stopped"]);
export type LaunchStatus = z.infer<typeof LaunchStatusSchema>;

/** Откуда задача в запуске: отмечена владельцем или зависимая от отмеченной. */
export const LaunchOriginSchema = z.enum(["picked", "dependent"]);
export type LaunchOrigin = z.infer<typeof LaunchOriginSchema>;

export const LaunchTaskSchema = z.object({
  project_id: z.number().int(),
  project_name: z.string(),
  task_id: TaskIdSchema,
  title: z.string(),
  status: TaskStatusSchema,
  merged: z.boolean(),
  origin: LaunchOriginSchema,
});
export type LaunchTask = z.infer<typeof LaunchTaskSchema>;

const Count = z.number().int().min(0);

export const LaunchProgressSchema = z.object({
  picked: Count,
  dependent: Count,
  work: Count,
  done: Count,
  returned: Count,
  held: Count,
  waiting: Count,
  cost_usd: z.number().min(0),
  tokens: Count,
});
export type LaunchProgress = z.infer<typeof LaunchProgressSchema>;

export const LaunchSchema = z.object({
  id: z.number().int(),
  status: LaunchStatusSchema,
  concurrency: LaunchConcurrencySchema,
  started: DateTimeSecSchema,
  finished: DateTimeSecSchema.nullable(),
  /** Почему закончен или остановлен; "" пока идёт. */
  reason: z.string(),
  progress: LaunchProgressSchema,
  tasks: z.array(LaunchTaskSchema),
  runners: z.array(RunnerSchema),
});
export type Launch = z.infer<typeof LaunchSchema>;

export const LaunchStateSchema = z.object({
  launch: LaunchSchema.nullable(),
});
export type LaunchState = z.infer<typeof LaunchStateSchema>;
