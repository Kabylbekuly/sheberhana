import { z } from "zod";

/** Через сколько минут без вывода живой запуск попадает в «Ждёт меня». */
export const DEFAULT_RUN_SILENT_MINUTES = 15;
export const RUN_SILENT_MINUTES_MIN = 1;
export const RUN_SILENT_MINUTES_MAX = 1440;

/** Настройки слежения за запусками. */
export const WatchSettingsSchema = z.object({
  run_silent_minutes: z.number().int().min(RUN_SILENT_MINUTES_MIN).max(RUN_SILENT_MINUTES_MAX),
});
export type WatchSettings = z.infer<typeof WatchSettingsSchema>;
