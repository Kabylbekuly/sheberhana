import { z } from "zod";

export const HealthSchema = z.object({
  ok: z.literal(true),
  service: z.literal("sheberhana"),
  version: z.string(),
  uptimeSec: z.number().nonnegative(),
  db: z.object({ schemaVersion: z.number().int().nonnegative() }),
  /** Настроенный SHEBERHANA_SITE_URL (без завершающего `/`); null — не задан. */
  site_url: z.string().nullable().optional(),
  /** Доступен ли адрес для людей снаружи машины (false для пустого, 127.0.0.1, localhost, [::1]). */
  site_url_public: z.boolean().optional(),
  /** Подсказка с примером tailnet, когда адрес не задан или локальный; null — адрес пригоден. */
  site_url_hint: z.string().nullable().optional(),
});

export type Health = z.infer<typeof HealthSchema>;
