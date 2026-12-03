import { z } from "zod";
import { ComplexitySchema, TaskIdSchema } from "./task.ts";

// Оценка агентов: звёзды владельца и проверяющего по задаче и цифры по субъектам.
// Субъект — агент, если запуск исполнителя был от агента, иначе модель (движок + модель) «без агента».

/** Звёзды 1–5. */
export const StarsSchema = z.number().int().min(1).max(5);

/** Что значат звёзды — для подсказок проверяющему и сайта. */
export const STARS_MEANING: Record<1 | 2 | 3 | 4 | 5, string> = {
  5: "сделано чисто, ничего не поправить",
  4: "мелочи",
  3: "работает, но есть заметные недочёты",
  2: "еле прошло",
  1: "одобряю вынужденно",
};

export const RatingByKindSchema = z.enum(["owner", "reviewer"]);
export type RatingByKind = z.infer<typeof RatingByKindSchema>;

const DateTimeSec = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
const DateTimeMin = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
const Count = z.number().int().min(0);

/** Оценка задачи. Кого оценили (agent_id, engine, model) — последний удачный запуск исполнителя на момент оценки. */
export const TaskRatingSchema = z.object({
  id: z.number().int(),
  project_id: z.number().int(),
  task_id: TaskIdSchema,
  by_kind: RatingByKindSchema,
  by_name: z.string(),
  stars: StarsSchema,
  text: z.string(),
  time: DateTimeSec,
  agent_id: z.number().int().nullable(),
  /** Пусто — у задачи не было запусков исполнителя. */
  engine: z.string(),
  model: z.string(),
});
export type TaskRating = z.infer<typeof TaskRatingSchema>;

/** Оценка владельца: `POST /api/projects/:pid/tasks/:id/rating`. */
export const RateTaskSchema = z.object({
  stars: StarsSchema,
  text: z.string().max(4000).optional(),
});
export type RateTask = z.infer<typeof RateTaskSchema>;

/** Цифры субъекта за период. */
export const RatingStatsSchema = z.object({
  /** Задач слито. */
  tasks: Count,
  /** Слито с первого раза: не было reject, bounced, check_failed. */
  first_time: Count,
  /** Среднее возвратов (reject + bounced) на задачу. */
  avg_returns: z.number().min(0),
  /** Пауз с вопросом (hold) — всего. */
  holds: Count,
  /** Упавших проверок при закрытии (check_failed) — всего. */
  check_failed: Count,
  /** Среднее время задачи: сумма seconds запусков исполнителя по задаче. */
  avg_seconds: Count,
  /** Средняя цена задачи: сумма расхода всех запусков по задаче. */
  avg_cost_usd: z.number().min(0),
  owner_stars: z.number().nullable(),
  owner_count: Count,
  reviewer_stars: z.number().nullable(),
  reviewer_count: Count,
});
export type RatingStats = z.infer<typeof RatingStatsSchema>;

export const RatingSubjectKindSchema = z.enum(["agent", "model"]);
export type RatingSubjectKind = z.infer<typeof RatingSubjectKindSchema>;

export const RatingRowSchema = RatingStatsSchema.extend({
  /** `agent:<id>` или `model:<engine>:<model>`. */
  key: z.string(),
  kind: RatingSubjectKindSchema,
  agent_id: z.number().int().nullable(),
  /** «Техлид · Fable» для агента с ролью, «Fable (без агента)» для анонимных. */
  label: z.string(),
  /** Ключ роли агента; у анонимных и агентов без роли — null. */
  role: z.string().nullable(),
  role_title: z.string().nullable(),
  engine: z.string(),
  /** id модели; пусто — модель движка по умолчанию. */
  model: z.string(),
  model_name: z.string(),
  /** Те же цифры по сложности задачи (нет сложности — normal). */
  by_complexity: z.object({
    easy: RatingStatsSchema.optional(),
    normal: RatingStatsSchema.optional(),
    hard: RatingStatsSchema.optional(),
  }),
});
export type RatingRow = z.infer<typeof RatingRowSchema>;

/** Задача в карточке агента. */
export const RatingTaskSchema = z.object({
  project_id: z.number().int(),
  task_id: TaskIdSchema,
  title: z.string(),
  complexity: ComplexitySchema,
  /** Время слияния. */
  merged: DateTimeMin,
  first_time: z.boolean(),
  returns: Count,
  /** Раздел «Итог» задачи (обрезан). */
  summary: z.string(),
  owner_stars: StarsSchema.nullable(),
  reviewer_stars: StarsSchema.nullable(),
});
export type RatingTask = z.infer<typeof RatingTaskSchema>;

/** `GET /api/ratings/agents/:id`: строка агента и последние 20 задач. */
export const AgentRatingSchema = z.object({
  row: RatingRowSchema,
  tasks: z.array(RatingTaskSchema),
});
export type AgentRating = z.infer<typeof AgentRatingSchema>;
