import { z } from "zod";

// Живая сессия агента у задачи (окно «Терминал»): процесс движка не умирает на вопросе владельцу, ответ и любое
// сообщение владельца доходят в ту же сессию — в stdin процесса (claude) или продолжением по id сессии (codex, qwen).

/** Ожидание ответа владельца по умолчанию и наибольшее, мин; 0 — не ждать (сразу пауза, как раньше). */
export const DEFAULT_LIVE_WAIT_MIN = 30;
export const LIVE_WAIT_MIN_MAX = 1440;

/** Наибольшая длина сообщения владельца в терминал. */
export const LIVE_INPUT_MAX = 8000;

/**
 * Состояние живой сессии: running — агент работает; waiting — ждёт ответа на свой вопрос; paused — владелец
 * остановил его и сессия ждёт «Продолжить» или сообщения.
 */
export const LiveStateKindSchema = z.enum(["running", "waiting", "paused"]);
export type LiveStateKind = z.infer<typeof LiveStateKindSchema>;

/**
 * Как сообщение доходит до агента: stdin — в поток ввода живого процесса (claude `--input-format stream-json`);
 * resume — после текущего хода продолжением той же сессии по её id.
 */
export const LiveModeSchema = z.enum(["stdin", "resume"]);
export type LiveMode = z.infer<typeof LiveModeSchema>;

export const LiveSessionSchema = z.object({
  /** У задачи есть живой исполнитель с сессией, которой можно писать. */
  live: z.boolean(),
  run_id: z.number().int().optional(),
  engine: z.string().optional(),
  mode: LiveModeSchema.optional(),
  state: LiveStateKindSchema.optional(),
  /** До какого времени сессия ждёт (waiting, paused), `YYYY-MM-DD HH:MM:SS`; потом — пауза задачи, как раньше. */
  wait_until: z.string().optional(),
  /** Сообщений владельца ждут конца текущего хода (режим resume). */
  queued: z.number().int().min(0).optional(),
});
export type LiveSession = z.infer<typeof LiveSessionSchema>;

/** Сообщение владельца агенту из окна «Терминал». */
export const LiveInputSchema = z
  .object({ text: z.string().max(LIVE_INPUT_MAX).refine((s) => s.trim() !== "", "пустое сообщение") })
  .strict();
export type LiveInput = z.infer<typeof LiveInputSchema>;

/**
 * Куда ушло сообщение: live — в живой процесс сейчас; queued — дойдёт после текущего хода (продолжение сессии);
 * answer — ответом на вопрос паузы (задача снята с паузы; агент продолжит ту же сессию).
 */
export const LiveDeliveredSchema = z.enum(["live", "queued", "answer"]);
export type LiveDelivered = z.infer<typeof LiveDeliveredSchema>;

export const LiveInputResultSchema = z.object({ delivered: LiveDeliveredSchema, session: LiveSessionSchema });
export type LiveInputResult = z.infer<typeof LiveInputResultSchema>;
