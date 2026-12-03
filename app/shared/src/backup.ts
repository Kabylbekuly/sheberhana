import { z } from "zod";

/**
 * Копия базы вне компьютера: раз в сутки сервис кладёт копию базы в папку (iCloud Drive, Google Drive,
 * внешний диск) или отправляет зашифрованной в приватный git-репозиторий.
 */

export const OffsiteKindSchema = z.enum(["none", "folder", "git"]);
export type OffsiteKind = z.infer<typeof OffsiteKindSchema>;

export const OFFSITE_KEEP_DEFAULT = 14;

export const OffsiteSettingsSchema = z
  .object({
    kind: OffsiteKindSchema,
    /** Папка для копий (kind = folder): абсолютный путь. */
    folder: z.string().trim().default(""),
    /** Адрес git-репозитория (kind = git): https://… или git@…; лучше приватный. */
    repo: z.string().trim().default(""),
    /** Сколько последних копий хранить там. */
    keep: z.number().int().min(1).max(365).default(OFFSITE_KEEP_DEFAULT),
    /** Шифровать копию в папке (в git шифруется всегда). */
    encrypt: z.boolean().default(false),
  })
  .superRefine((s, ctx) => {
    if (s.kind === "folder" && !s.folder.startsWith("/")) {
      ctx.addIssue({ code: "custom", path: ["folder"], message: "укажите полный путь к папке, начиная с /" });
    }
    if (s.kind === "git" && !/^(https:\/\/|git@|ssh:\/\/)\S+$/.test(s.repo)) {
      ctx.addIssue({ code: "custom", path: ["repo"], message: "адрес репозитория: https://… или git@…" });
    }
  });
export type OffsiteSettings = z.infer<typeof OffsiteSettingsSchema>;
export type OffsiteSettingsInput = z.input<typeof OffsiteSettingsSchema>;

export const OffsiteRunSchema = z.object({
  /** Когда, «YYYY-MM-DD HH:MM:SS». */
  time: z.string(),
  ok: z.boolean(),
  kind: OffsiteKindSchema,
  /** Имя файла копии там. */
  file: z.string().default(""),
  /** Что сделано или почему не вышло. */
  message: z.string(),
});
export type OffsiteRun = z.infer<typeof OffsiteRunSchema>;

export const LocalBackupSchema = z.object({
  name: z.string(),
  size: z.number().int().min(0),
  time: z.string(),
});
export type LocalBackup = z.infer<typeof LocalBackupSchema>;

/** Состояние последней попытки суточной копии: файл, размер, прошла ли проверка, текст ошибки. */
export const LocalBackupStateSchema = z.object({
  /** Когда, «YYYY-MM-DD HH:MM:SS». */
  time: z.string(),
  ok: z.boolean(),
  /** Имя файла копии (при сбое проверки — уже с суффиксом .bad). */
  file: z.string().default(""),
  size: z.number().int().min(0).default(0),
  /** Копия открыта только на чтение и прошла integrity_check и сверку с живой базой. */
  verified: z.boolean(),
  /** Почему не вышло; у годной копии пусто. */
  error: z.string().default(""),
});
export type LocalBackupState = z.infer<typeof LocalBackupStateSchema>;

/** Копия старше стольких часов (последняя проверенная) попадает в «Ждёт меня». */
export const BACKUP_STALE_HOURS = 36;

export const BackupStatusSchema = z.object({
  /** Последняя попытка суточной копии; не было — null или поле опущено. */
  local_last: LocalBackupStateSchema.nullable().optional(),
  /** Последняя проверенная суточная копия. */
  local_last_ok: LocalBackupStateSchema.nullable().optional(),
  settings: OffsiteSettingsSchema,
  /** Последняя отправка наружу; не было — null. */
  last: OffsiteRunSchema.nullable(),
  /** Последняя удачная отправка; не было — null. */
  last_ok: OffsiteRunSchema.nullable(),
  /** Папка суточных копий на этом компьютере. */
  local_dir: z.string(),
  local: z.array(LocalBackupSchema),
  /** Файл ключа шифрования: без него зашифрованную копию не прочитать. */
  key_file: z.string(),
  /** Команда восстановления из зашифрованной копии. */
  restore_hint: z.string(),
});
export type BackupStatus = z.infer<typeof BackupStatusSchema>;
