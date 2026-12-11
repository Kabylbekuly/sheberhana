import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";

/**
 * «Осмотр» (как бот Look around в Orca): по расписанию сервис дёшево, без модели, собирает факты о фабрике
 * и выдаёт не больше LOOK_AROUND_MAX предложений — заголовок, «почему» с цифрами и одно действие кнопкой.
 * «Не сейчас» скрывает предложение, пока его факты не изменятся (отпечаток fingerprint).
 */

/** Сколько предложений показывать за раз. */
export const LOOK_AROUND_MAX = 3;
/** Период осмотра по умолчанию, минуты. */
export const LOOK_AROUND_INTERVAL_MIN = 30;

/** Правило фактов, давшее предложение. */
export const LookRuleSchema = z.enum([
  "fuse",
  "unmerged_stale",
  "branch_conflict",
  "queue_idle",
  "autoplay_off",
  "autopilot_off",
  "hold_stale",
  "engine_limit",
  "plan_limit",
  "slow_service",
]);
export type LookRule = z.infer<typeof LookRuleSchema>;

/**
 * Действие кнопки — только существующие операции доски:
 *  merge — влить задачу (или все невлитые проекта без task_id) очередью слияния;
 *  retry_merge — перезапустить слияние задачи: при конфликте очередь вернёт её агенту;
 *  answer — ответить на вопрос паузы вариантом option (с 1); resume — снять паузу;
 *  autoplay_until_evening / autopilot_until_evening — включить автоплей / автопилот проекта до вечера;
 *  start_next — запустить исполнителя на следующую незаблокированную задачу task_id;
 *  switch_engine — отдать задачу движку engine (модели model) через автопилотное «следующее звено»;
 *  fuse_reset — «Продолжить» после предохранителя; restart_when_free — перезапустить службу, когда очередь освободится;
 *  open — только ссылка href (нечего безопасно сделать одной кнопкой).
 */
export const LookActionKindSchema = z.enum([
  "merge",
  "retry_merge",
  "answer",
  "resume",
  "autoplay_until_evening",
  "autopilot_until_evening",
  "start_next",
  "switch_engine",
  "fuse_reset",
  "restart_when_free",
  "open",
]);
export type LookActionKind = z.infer<typeof LookActionKindSchema>;

export const LookActionSchema = z.object({
  kind: LookActionKindSchema,
  project_id: z.number().int().nonnegative(),
  task_id: z.string().optional(),
  option: z.number().int().positive().optional(),
  engine: z.string().optional(),
  model: z.string().optional(),
  href: z.string().optional(),
});
export type LookAction = z.infer<typeof LookActionSchema>;

export const LookStatusSchema = z.enum(["open", "done", "failed"]);
export type LookStatus = z.infer<typeof LookStatusSchema>;

export const LookSuggestionSchema = z.object({
  /** Ключ предложения: правило и предмет («unmerged_stale:3», «hold_stale:3:SPR-1-WEB-X»). */
  id: z.string().min(1),
  rule: LookRuleSchema,
  project_id: z.number().int().nonnegative(),
  project_name: z.string(),
  task_id: z.string().nullable(),
  title: z.string(),
  /** Почему — одна-две фразы с цифрами. */
  why: z.string(),
  /** Подпись кнопки — вопрос-действие («Влить 3 задачи?»). */
  ask: z.string(),
  action: LookActionSchema,
  /** Важность: больше — выше. */
  score: z.number(),
  /** Отпечаток фактов: «Не сейчас» действует, пока он тот же. */
  fingerprint: z.string(),
  status: LookStatusSchema,
  /** Итог нажатия кнопки (успех или причина отказа). */
  result: z.string().optional(),
  /** Строки подробностей (необязательно; старые предложения без них). */
  detail: z.array(z.string()).optional(),
  created: DateTimeSecSchema,
});
export type LookSuggestion = z.infer<typeof LookSuggestionSchema>;

export const LookRunSchema = z.object({
  at: DateTimeSecSchema,
  ms: z.number().int().nonnegative(),
  /** Сколько предложений нашли правила до отбора. */
  found: z.number().int().nonnegative(),
  /** Почему проход не удался; пусто — удался. */
  error: z.string(),
  /** Кто запустил: расписание или кнопка. */
  by: z.enum(["schedule", "owner", "mcp"]),
});
export type LookRun = z.infer<typeof LookRunSchema>;

export const LookAroundSchema = z.object({
  now: DateTimeSecSchema,
  running: z.boolean(),
  last_run: LookRunSchema.nullable(),
  interval_min: z.number().int().positive(),
  /** Формулировать «почему» сложных случаев дешёвой моделью (по умолчанию выключено). */
  llm: z.boolean(),
  /** Не больше LOOK_AROUND_MAX, по важности. */
  suggestions: z.array(LookSuggestionSchema),
  /** Сколько предложений скрыто «Не сейчас» при тех же фактах. */
  hidden: z.number().int().nonnegative(),
  /** Перезапуск службы ждёт, когда очередь освободится. */
  restart_pending: z.boolean(),
});
export type LookAround = z.infer<typeof LookAroundSchema>;

export const LookAroundSettingsSchema = z
  .object({
    interval_min: z.number().int().min(5).max(24 * 60).optional(),
    llm: z.boolean().optional(),
  })
  .strict();
export type LookAroundSettings = z.infer<typeof LookAroundSettingsSchema>;

export const LookActResultSchema = z.object({ ok: z.boolean(), text: z.string(), look: LookAroundSchema });
export type LookActResult = z.infer<typeof LookActResultSchema>;
