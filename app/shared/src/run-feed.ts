import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";

/** Лента запуска: ход запуска шагами «подумал / прочитал / искал / изменил / запустил / спросил / итог»; owner — сообщение владельца в терминал. */
export const RunFeedKindSchema = z.enum(["start", "think", "read", "search", "edit", "run", "ask", "note", "owner", "other", "end"]);
export type RunFeedKind = z.infer<typeof RunFeedKindSchema>;

/** Наибольшая длина заголовка пункта ленты. */
export const RUN_FEED_TITLE_MAX = 160;

export const RunFeedItemSchema = z.object({
  kind: RunFeedKindSchema,
  /** Время первого шага пункта. */
  at: DateTimeSecSchema,
  /** Время последнего слитого шага; есть только у слитых пунктов. */
  until: DateTimeSecSchema.optional(),
  /** Одна строка: «прочитал app/x.ts», «прочитал 4 файла», «запустил npm test», «подумал». */
  title: z
    .string()
    .min(1)
    .max(RUN_FEED_TITLE_MAX)
    .refine((s) => !/[\r\n]/.test(s), "заголовок — одна строка"),
  /** Полный текст: мысль целиком, команда целиком, пути через перевод строки. */
  text: z.string(),
  /** Инструмент шага (`Read`, `exec_command`, …); у слитых — инструмент первого шага. */
  tool: z.string().optional(),
  /** Сколько шагов лога слито в пункт. */
  count: z.number().int().min(1),
});
export type RunFeedItem = z.infer<typeof RunFeedItemSchema>;

export const RunFeedSchema = z.object({
  run_id: z.number().int(),
  items: z.array(RunFeedItemSchema),
  /** Лог прочитан не целиком (больше предела байт) или лишние первые пункты отброшены. */
  truncated: z.boolean(),
  /** Размер файла лога в байтах; нет файла — 0. */
  bytes: z.number().int().min(0),
});
export type RunFeed = z.infer<typeof RunFeedSchema>;
