import { z } from "zod";
import { CheckSlotStatsSchema } from "./events.ts";

// Почему задачи стоят: ответ GET /api/projects/:pid/waiting. Сервис считает тем же, что запуск исполнителя
// (startBlocker, допуск по машине, предел сессий движка), сайт только показывает.

/**
 * Вид причины ожидания новой задачи:
 * dep — ждёт зависимость (blocker_id — первая незакрытая или невлитая);
 * scope — пересекается по scope с задачей (blocker_id) или scope пуст / карточка не заполнена (без blocker_id);
 * no_runner — исполнителей max_runners или нет свободного исполнителя, а автозапуск выключен;
 * engine — заняты все сессии движка (engine_concurrency);
 * memory — мало свободной памяти для нового исполнителя или давление памяти высокое (машина перегружена);
 * cpu — нагрузка за минуту выше порога (машина перегружена).
 */
export const WaitKindSchema = z.enum(["dep", "scope", "no_runner", "engine", "memory", "cpu"]);
export type WaitKind = z.infer<typeof WaitKindSchema>;

/** Почему одна новая задача не стартует. */
export const TaskWaitingSchema = z.object({
  task_id: z.string(),
  kind: WaitKindSchema,
  /** Причина одной строкой — тот же текст, что в отказе запуска. */
  text: z.string(),
  /** Задача, которая мешает (для ссылки): зависимость или пересечение по scope. */
  blocker_id: z.string().optional(),
  /** Движок, сессий которого ждёт задача (kind engine). */
  engine: z.string().optional(),
});
export type TaskWaiting = z.infer<typeof TaskWaitingSchema>;

/** Занятость сессий одного движка; limit нет — у движка нет предела. */
export const EngineLoadSchema = z.object({
  engine: z.string(),
  busy: z.number().int().nonnegative(),
  limit: z.number().int().positive().optional(),
});
export type EngineLoad = z.infer<typeof EngineLoadSchema>;

/** Память машины для допуска нового исполнителя; без показаний машины (тестовый сервис) — поля памяти нет. */
export const MemoryLoadSchema = z.object({
  /** Доступная память сейчас, байт. */
  available_bytes: z.number().int().nonnegative(),
  /** Сколько нужно свободной для нового исполнителя (запас + агенты + ждущие проверки), байт. */
  need_bytes: z.number().int().nonnegative(),
  /** Запас min_free_mb, байт. */
  min_free_bytes: z.number().int().nonnegative(),
  load1: z.number().nonnegative(),
  cores: z.number().int().positive(),
});
export type MemoryLoad = z.infer<typeof MemoryLoadSchema>;

/** Загрузка: исполнители проекта, движки и проверки машины, память и причина недопуска. */
export const ProjectLoadSchema = z.object({
  runners: z.object({
    /** Живые исполнители проекта. */
    live: z.number().int().nonnegative(),
    /** Из них без задачи. */
    idle: z.number().int().nonnegative(),
    /** Предел max_runners проекта. */
    max: z.number().int().positive(),
  }),
  auto_start: z.boolean(),
  engines: z.array(EngineLoadSchema),
  checks: CheckSlotStatsSchema,
  memory: MemoryLoadSchema.optional(),
  /** Почему новый исполнитель сейчас не допускается (память или процессор); нет — допускается. */
  admit: z.object({ kind: z.enum(["memory", "cpu"]), text: z.string() }).optional(),
  /**
   * true — данные машины скрыты (вход с телефона): engines пуст, memory нет, тексты причин engine/memory/cpu
   * без имён движков и показаний машины.
   */
  machine_hidden: z.boolean().optional(),
});
export type ProjectLoad = z.infer<typeof ProjectLoadSchema>;

/** Ответ GET /api/projects/:pid/waiting: причины по новым задачам (только стоящим) и загрузка. */
export const ProjectWaitingSchema = z.object({
  tasks: z.array(TaskWaitingSchema),
  load: ProjectLoadSchema,
});
export type ProjectWaiting = z.infer<typeof ProjectWaitingSchema>;

/** Пределы запаса памяти для допуска исполнителя, МБ: ниже машина уходит в подкачку, выше смысла нет. */
/** Машина с памятью не больше этого числа гигабайт — маленькая: отказ по памяти и страница «Движки» говорят об этом прямо. */
export const SMALL_MACHINE_GB = 8;
export const MIN_FREE_MB_MIN = 512;
export const MIN_FREE_MB_MAX = 16384;

/**
 * Запас памяти машины (`GET` и `PUT /api/engines/memory`): новый исполнитель стартует, только если доступно не меньше
 * запаса и ещё `agent_mb` на агента. Без настройки владельца запас считается от объёма памяти машины.
 */
export const MemorySettingsSchema = z.object({
  /** Вся память машины, байт. */
  total_bytes: z.number().int().positive(),
  /** Доступная память сейчас, байт. */
  available_bytes: z.number().int().nonnegative(),
  /** Запас, который действует сейчас, МБ. */
  min_free_mb: z.number().int().positive(),
  /** Запас по умолчанию для этой машины (от объёма памяти), МБ. */
  auto_min_free_mb: z.number().int().positive(),
  /** true — запас задал владелец, false — действует запас по умолчанию. */
  custom: z.boolean(),
  /** Сколько памяти нужно каждому новому агенту сверх запаса, МБ. */
  agent_mb: z.number().int().positive(),
});
export type MemorySettings = z.infer<typeof MemorySettingsSchema>;

/** Новый запас, МБ; null — вернуть запас по умолчанию для этой машины. */
export const UpdateMemorySettingsSchema = z
  .object({ min_free_mb: z.number().int().min(MIN_FREE_MB_MIN).max(MIN_FREE_MB_MAX).nullable() })
  .strict();
export type UpdateMemorySettings = z.infer<typeof UpdateMemorySettingsSchema>;

/** Давление памяти по оценке системы (macOS): норма, высокое (система сжимает и выгружает память), критическое. */
export const MemoryPressureSchema = z.enum(["normal", "warn", "critical"]);
export type MemoryPressure = z.infer<typeof MemoryPressureSchema>;

/** Пределы сторожа запуска исполнителя по умолчанию и наибольшие, мин; 0 — предел выключен. */
export const DEFAULT_RUN_SILENT_MIN = 25;
export const DEFAULT_RUN_MAX_MIN = 120;
export const RUN_SILENT_MIN_MAX = 240;
export const RUN_MAX_MIN_MAX = 1440;

/** Состояние машины для сторожа запуска и допуска: нагрузка, давление памяти, подкачка, перегрузка. */
export const MachineStateSchema = z.object({
  /** Средняя загрузка за минуту. */
  load1: z.number().nonnegative(),
  cores: z.number().int().positive(),
  /** Нагрузка за минуту, с которой машина перегружена (порог на ядро × ядра); 0 — нагрузка не учитывается. */
  load_limit: z.number().nonnegative(),
  /** Давление памяти; null — система не сообщает (не macOS). */
  pressure: MemoryPressureSchema.nullable(),
  /** Подкачка, байт; нет — система не сообщает. */
  swap_used_bytes: z.number().int().nonnegative().optional(),
  swap_total_bytes: z.number().int().nonnegative().optional(),
  /** Почему машина сейчас перегружена; null — в норме. */
  overloaded: z.string().nullable(),
});
export type MachineState = z.infer<typeof MachineStateSchema>;

/**
 * Сторож запуска исполнителя (`GET` и `PUT /api/engines/run-limits`): пределы тишины и всего запуска, мин (0 — выключен).
 * Время, пока машина перегружена, в пределы не идёт, но продлить предел оно может не больше чем вдвое.
 */
export const RunLimitsSchema = z.object({
  run_silent_min: z.number().int().nonnegative(),
  run_max_min: z.number().int().nonnegative(),
  default_silent_min: z.number().int().nonnegative(),
  default_max_min: z.number().int().nonnegative(),
  /** true — предел задал владелец, false — действует по умолчанию. */
  custom_silent: z.boolean(),
  custom_max: z.boolean(),
  /** Живая сессия (окно «Терминал»): сколько ждать ответа владельца, мин (0 — не ждать); нет — сервис старше. */
  live_wait_min: z.number().int().nonnegative().optional(),
  default_live_wait_min: z.number().int().nonnegative().optional(),
  custom_live_wait: z.boolean().optional(),
  machine: MachineStateSchema,
});
export type RunLimits = z.infer<typeof RunLimitsSchema>;

/** Новые пределы, мин; null — вернуть по умолчанию; поля нет — не менять. */
export const UpdateRunLimitsSchema = z
  .object({
    run_silent_min: z.number().int().min(0).max(RUN_SILENT_MIN_MAX).nullable().optional(),
    run_max_min: z.number().int().min(0).max(RUN_MAX_MIN_MAX).nullable().optional(),
    live_wait_min: z.number().int().min(0).max(RUN_MAX_MIN_MAX).nullable().optional(),
  })
  .strict();
export type UpdateRunLimits = z.infer<typeof UpdateRunLimitsSchema>;
