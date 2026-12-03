import { z } from "zod";

/** Диапазон портов предпросмотров задач. */
export const PREVIEW_PORT_MIN = 4400;
export const PREVIEW_PORT_MAX = 4499;
/** Сколько строк вывода команды предпросмотра отдаёт GET. */
export const PREVIEW_LOG_LINES = 100;
/** Сколько предпросмотров живут одновременно: новый сверх предела гасит самый старый. */
export const PREVIEW_MAX = 3;

/** Сколько страниц снимается до/после у задачи сайта. */
export const SCREENSHOT_PAGES_MAX = 20;
/** Окно снимка: ширина и высота, пиксели. */
export const SCREENSHOT_VIEWPORT = { width: 1280, height: 800 } as const;

const PagePathSchema = z
  .string()
  .max(500)
  .regex(/^\/\S*$/, "путь должен начинаться с «/»");

/**
 * Предпросмотр задачи в проекте: команда dev-сервера (в ней `{port}` заменяется выделенным портом)
 * и путь страницы после адреса (например `/projects`); нет пути — корень.
 * `pages` — пути страниц для снимков до/после у задач сайта (WEB); нет — снимается `url_path` или корень.
 */
export const ProjectPreviewSchema = z.object({
  command: z.string().trim().min(1).max(2000),
  url_path: PagePathSchema.optional(),
  pages: z.array(PagePathSchema).max(SCREENSHOT_PAGES_MAX).optional(),
});
export type ProjectPreview = z.infer<typeof ProjectPreviewSchema>;

/** starting — ждём, пока порт ответит; ready — сервер отвечает; failed — команда упала или не дождались порта. */
export const PreviewStatusSchema = z.enum(["starting", "ready", "failed"]);
export type PreviewStatus = z.infer<typeof PreviewStatusSchema>;

export const PreviewSchema = z.object({
  task_id: z.string(),
  status: PreviewStatusSchema,
  url: z.string(),
  port: z.number().int(),
  /** Когда запущен, ISO-время. */
  started: z.string(),
  /** Последние строки вывода (stdout и stderr вместе), не больше PREVIEW_LOG_LINES. */
  log: z.array(z.string()),
  /** Почему failed (код выхода, таймаут); у остальных статусов нет. */
  error: z.string().optional(),
});
export type Preview = z.infer<typeof PreviewSchema>;

export const PreviewStopResultSchema = z.object({ stopped: z.boolean() });
export type PreviewStopResult = z.infer<typeof PreviewStopResultSchema>;
