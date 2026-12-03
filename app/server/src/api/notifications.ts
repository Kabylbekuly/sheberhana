import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  NotificationListQuerySchema,
  NotificationPageSchema,
  NotificationReadAllResultSchema,
  NotificationSchema,
  NotificationSettingsSchema,
  NotificationUnreadCountSchema,
  DEFAULT_TELEGRAM_STATUS,
  TelegramPairSchema,
  TelegramStatusSchema,
  TelegramTokenInputSchema,
} from "@sheberhana/shared";
import type { NotificationSettings } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import {
  getNotificationSettings,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  setNotificationSettings,
  unreadNotificationCount,
} from "../db/notifications.ts";
import type { TelegramChannel } from "../notify/telegram.ts";
import { parseBody } from "./errors.ts";

const ReadAllBodySchema = z.object({
  project_id: z.number().int().positive().optional(),
});

function parseId(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new BoardError("bad_request", `Неверный номер уведомления: ${raw}`);
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) throw new BoardError("bad_request", `Неверный номер уведомления: ${raw}`);
  return id;
}

function parseOptionalProject(raw: unknown): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw new BoardError("bad_request", `Неверный номер проекта: ${String(raw)}`);
  }
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) throw new BoardError("bad_request", `Неверный номер проекта: ${raw}`);
  return id;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerNotifications(app, { db: ctx.db, ...(ctx.telegram ? { telegram: ctx.telegram } : {}) });
}

export function registerNotifications(
  app: FastifyInstance,
  opts: { db: DatabaseSync; telegram?: TelegramChannel },
): void {
  const { db, telegram } = opts;

  const telegramStatus = () => TelegramStatusSchema.parse(telegram?.status() ?? DEFAULT_TELEGRAM_STATUS);
  const withTelegram = (s: NotificationSettings) =>
    NotificationSettingsSchema.parse({ ...s, telegram: telegramStatus() });
  const needTelegram = (): TelegramChannel => {
    if (!telegram) throw new BoardError("conflict", "Канал Telegram не настроен в этом запуске сервиса");
    return telegram;
  };

  app.get("/api/notifications", async (req) => {
    const parsed = NotificationListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      const why = parsed.error.issues
        .map((i) => `${i.path.join(".") || "запрос"}: ${i.message}`)
        .join("; ");
      throw new BoardError("bad_request", `Неверные параметры ленты уведомлений (${why})`);
    }
    const { unread, limit, before, project } = parsed.data;
    return NotificationPageSchema.parse(
      listNotifications(db, {
        ...(unread !== undefined ? { unread } : {}),
        limit,
        ...(before !== undefined ? { before } : {}),
        ...(project !== undefined ? { project_id: project } : {}),
      }),
    );
  });

  app.get<{ Querystring: { project?: string } }>("/api/notifications/unread-count", async (req) => {
    const projectId = parseOptionalProject(req.query.project);
    return NotificationUnreadCountSchema.parse({ count: unreadNotificationCount(db, projectId) });
  });

  app.post("/api/notifications/read-all", async (req) => {
    const body = req.body === undefined || req.body === null ? {} : parseBody(ReadAllBodySchema, req.body);
    const updated = markAllNotificationsRead(db, body.project_id);
    return NotificationReadAllResultSchema.parse({ updated });
  });

  app.get("/api/notifications/settings", async () => withTelegram(getNotificationSettings(db)));

  app.put("/api/notifications/settings", async (req) => {
    // состояние Telegram — только для чтения, в настройки не пишется
    const { telegram: _ignored, ...data } = parseBody(NotificationSettingsSchema, req.body);
    return withTelegram(setNotificationSettings(db, data));
  });

  // Telegram: токен бота (в ответе только состояние), код привязки, пробное сообщение, отключение
  app.put("/api/notifications/telegram", async (req) => {
    const ch = needTelegram();
    const { token } = parseBody(TelegramTokenInputSchema, req.body);
    return TelegramStatusSchema.parse(await ch.setToken(token));
  });

  app.post("/api/notifications/telegram/pair", async () => TelegramPairSchema.parse(needTelegram().pair()));

  app.post("/api/notifications/telegram/test", async () => {
    const ch = needTelegram();
    await ch.sendTest();
    return TelegramStatusSchema.parse(ch.status());
  });

  app.delete("/api/notifications/telegram", async () => TelegramStatusSchema.parse(await needTelegram().remove()));

  app.post<{ Params: { id: string } }>("/api/notifications/:id/read", async (req) => {
    const id = parseId(req.params.id);
    const updated = markNotificationRead(db, id);
    if (!updated) throw new BoardError("not_found", `Уведомление ${id} не найдено`);
    return NotificationSchema.parse(updated);
  });
}
