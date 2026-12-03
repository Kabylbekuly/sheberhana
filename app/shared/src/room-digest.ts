import { z } from "zod";
import { parseCron } from "./automation.ts";

// Сводки чата команды (docs/TEAM-CHAT.md, этап 5 «Отчёты»): расписание (cron автоматизаций, местное время сервиса;
// пустая строка — выключено), отметки отправки, тела и ответы маршрутов server/src/api/rooms-digest.ts.

export const DigestKindSchema = z.enum(["owner", "group"]);
export type DigestKind = z.infer<typeof DigestKindSchema>;
export const DIGEST_KINDS: readonly DigestKind[] = DigestKindSchema.options;

/** Утро владельцу — пн–пт 9:00; неделя в группу — пн 9:30. */
export const DEFAULT_DIGEST_SETTINGS = { owner_cron: "0 9 * * 1,2,3,4,5", group_cron: "30 9 * * 1" } as const;

/** Расписание: cron или пустая строка (выключено). */
export const DigestCronSchema = z
  .string()
  .trim()
  .max(200)
  .superRefine((v, ctx) => {
    if (v === "") return;
    const r = parseCron(v);
    if (!r.ok) ctx.addIssue({ code: "custom", message: `cron: ${r.error}` });
  });

export const DigestSettingsSchema = z.object({ owner_cron: DigestCronSchema, group_cron: DigestCronSchema });
export type DigestSettings = z.infer<typeof DigestSettingsSchema>;

/** PUT …/room/digest — меняются только переданные поля. */
export const DigestSettingsPatchSchema = DigestSettingsSchema.partial().strict();
export type DigestSettingsPatch = z.infer<typeof DigestSettingsPatchSchema>;

export const DigestRunStatusSchema = z.enum(["sent", "skipped"]);

/** Отметка минуты расписания: отправлена или пропущена. */
export const DigestRunSchema = z.object({
  room_id: z.number().int(),
  kind: DigestKindSchema,
  slot: z.string(),
  status: DigestRunStatusSchema,
  at: z.string(),
  note: z.string(),
});
export type DigestRun = z.infer<typeof DigestRunSchema>;

/** Ответ GET/PUT …/room/digest: расписание, расписание по умолчанию и последние отметки. */
export const RoomDigestViewSchema = z.object({
  settings: DigestSettingsSchema,
  defaults: DigestSettingsSchema,
  runs: z.array(DigestRunSchema),
});
export type RoomDigestView = z.infer<typeof RoomDigestViewSchema>;

/** POST …/room/digest/preview — какая сводка. */
export const DigestPreviewBodySchema = z.object({ kind: DigestKindSchema }).strict();
export type DigestPreviewBody = z.infer<typeof DigestPreviewBodySchema>;

/** Ответ превью: текст сводки сейчас, без отправки. */
export const DigestPreviewSchema = z.object({ kind: DigestKindSchema, text: z.string() });
export type DigestPreview = z.infer<typeof DigestPreviewSchema>;
