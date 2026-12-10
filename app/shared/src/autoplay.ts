import { z } from "zod";

/**
 * Автоплей проекта с необязательным сроком.
 *
 * Контракт:
 *   GET /api/projects/:pid/autoplay → AutoplayState
 *   PUT /api/projects/:pid/autoplay ← AutoplayUpdate, ответ AutoplayState
 *   MCP set_autoplay({ project_id, enabled, until? })
 *
 * until в запросе — ISO 8601 с Z или смещением (2026-12-10T22:00:00+05:00) либо литерал "evening".
 * Голое время (HH:mm) и дата без пояса невалидны. В ответе until — ISO UTC (…Z) либо null (бессрочно / выключено).
 * enabled:false вместе с until невалидно; enabled:true без until сохраняет бессрочное включение.
 * Схема проверяет формат, календарь и пояс; что срок в будущем, проверяет сервер.
 */

export const AUTOPLAY_EVENING = "evening";

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/** Календарно корректный ISO 8601 с Z или смещением. */
export function isValidIsoWithZone(s: string): boolean {
  const m = ISO_RE.exec(s);
  if (!m) return false;
  const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number) as [number, number, number, number, number];
  const sec = m[6] === undefined ? 0 : Number(m[6]);
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || sec > 59) return false;
  if (m[8] !== undefined && (Number(m[8]) > 23 || Number(m[9]) > 59)) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export const AutoplayUntilSchema = z.string().refine((s) => s === AUTOPLAY_EVENING || isValidIsoWithZone(s), {
  message: "until: ISO 8601 с Z или смещением либо evening",
});

export const AutoplayUpdateSchema = z
  .object({ enabled: z.boolean(), until: AutoplayUntilSchema.optional() })
  .refine((v) => v.enabled || v.until === undefined, { message: "until нельзя вместе с enabled:false", path: ["until"] });
export type AutoplayUpdate = z.infer<typeof AutoplayUpdateSchema>;

export const AutoplayStateSchema = z.object({
  enabled: z.boolean(),
  /** ISO UTC (…Z) либо null */
  until: z
    .string()
    .refine((s) => s.endsWith("Z") && isValidIsoWithZone(s), { message: "until: ISO UTC" })
    .nullable(),
});
export type AutoplayState = z.infer<typeof AutoplayStateSchema>;
