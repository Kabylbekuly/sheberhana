import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";

/** Виды уведомлений сервиса. */
export const NOTIFICATION_KINDS = [
  "hold_question",
  "failed",
  "ready_to_accept",
  "merged",
  "quota_warn",
  "runners_idle",
  "orchestra_waiting",
  /** Сводка чата команды владельцу по расписанию (rooms/digest.ts). */
  "room_digest",
] as const;

export const NotificationKindSchema = z.enum(NOTIFICATION_KINDS);
export type NotificationKind = z.infer<typeof NotificationKindSchema>;

export const NOTIFICATION_KIND_LABEL: Record<NotificationKind, string> = {
  hold_question: "Вопрос агента",
  failed: "Сбой",
  ready_to_accept: "Готово к приёмке",
  merged: "Влито",
  quota_warn: "Запас на исходе",
  runners_idle: "Исполнители закончили",
  orchestra_waiting: "Оркестр ждёт решения",
  room_digest: "Сводка чата",
};

/** Каналы доставки уведомлений. */
export const NOTIFICATION_CHANNELS = ["app", "browser", "telegram"] as const;
export const NotificationChannelSchema = z.enum(NOTIFICATION_CHANNELS);
export type NotificationChannel = z.infer<typeof NotificationChannelSchema>;

/** Какие каналы включены для одного вида уведомления. */
export const NotificationChannelsSchema = z.object({
  /** Лента в приложении — всегда. */
  app: z.literal(true).default(true),
  browser: z.boolean().default(false),
  telegram: z.boolean().default(false),
});
export type NotificationChannels = z.infer<typeof NotificationChannelsSchema>;

/** Время суток «HH:MM» (00:00..23:59). */
export const ClockTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** Тихие часы: с `from` до `to` (могут переходить через полночь, например 23:00–08:00). */
export const QuietHoursSchema = z.object({
  from: ClockTimeSchema,
  to: ClockTimeSchema,
});
export type QuietHours = z.infer<typeof QuietHoursSchema>;

/** Запись в ленте уведомлений. */
export const NotificationSchema = z.object({
  id: z.number().int(),
  kind: NotificationKindSchema,
  project_id: z.number().int(),
  task_id: z.string().min(1).optional(),
  title: z.string(),
  text: z.string(),
  url: z.string(),
  time: DateTimeSecSchema,
  read: z.boolean(),
  /** Каналы, в которые запись отправлена (с учётом правил и тихих часов). */
  channels: z.array(NotificationChannelSchema).optional(),
});
export type Notification = z.infer<typeof NotificationSchema>;

/**
 * Правила по умолчанию: `app` везде, `browser` у `hold_question`, `failed`, `ready_to_accept`;
 * `telegram` у `room_digest` (утренняя сводка чата и раньше уходила в чат владельца с ботом).
 */
export const DEFAULT_NOTIFICATION_RULES: Record<NotificationKind, NotificationChannels> = {
  hold_question: { app: true, browser: true, telegram: false },
  failed: { app: true, browser: true, telegram: false },
  ready_to_accept: { app: true, browser: true, telegram: false },
  merged: { app: true, browser: false, telegram: false },
  quota_warn: { app: true, browser: false, telegram: false },
  runners_idle: { app: true, browser: false, telegram: false },
  orchestra_waiting: { app: true, browser: false, telegram: false },
  room_digest: { app: true, browser: false, telegram: true },
};

export const NotificationRulesSchema = z.object({
  hold_question: NotificationChannelsSchema.default(() => ({ ...DEFAULT_NOTIFICATION_RULES.hold_question })),
  failed: NotificationChannelsSchema.default(() => ({ ...DEFAULT_NOTIFICATION_RULES.failed })),
  ready_to_accept: NotificationChannelsSchema.default(() => ({ ...DEFAULT_NOTIFICATION_RULES.ready_to_accept })),
  merged: NotificationChannelsSchema.default(() => ({ ...DEFAULT_NOTIFICATION_RULES.merged })),
  quota_warn: NotificationChannelsSchema.default(() => ({ ...DEFAULT_NOTIFICATION_RULES.quota_warn })),
  runners_idle: NotificationChannelsSchema.default(() => ({ ...DEFAULT_NOTIFICATION_RULES.runners_idle })),
  orchestra_waiting: NotificationChannelsSchema.default(() => ({ ...DEFAULT_NOTIFICATION_RULES.orchestra_waiting })),
  room_digest: NotificationChannelsSchema.default(() => ({ ...DEFAULT_NOTIFICATION_RULES.room_digest })),
});
export type NotificationRules = z.infer<typeof NotificationRulesSchema>;

/** Состояние канала Telegram (без токена и без id чата). */
export const TelegramStatusSchema = z.object({
  /** Токен бота сохранён (файл `<SHEBERHANA_HOME>/telegram-token`). */
  configured: z.boolean(),
  /** Имя бота (`username` из getMe); null — бот не настроен. */
  bot: z.string().nullable(),
  /** Чат владельца привязан. */
  paired: z.boolean(),
  /** Выдан код привязки, и он ещё действует. */
  pairing: z.boolean(),
  /** Последняя ошибка отправки или опроса; null — ошибок не было. */
  last_error: z.string().nullable(),
  last_error_at: DateTimeSecSchema.nullable(),
});
export type TelegramStatus = z.infer<typeof TelegramStatusSchema>;

export const DEFAULT_TELEGRAM_STATUS: TelegramStatus = {
  configured: false,
  bot: null,
  paired: false,
  pairing: false,
  last_error: null,
  last_error_at: null,
};

/** Тело PUT /api/notifications/telegram. */
export const TelegramTokenInputSchema = z.object({
  token: z
    .string()
    .trim()
    .regex(/^\d+:[A-Za-z0-9_-]+$/, "ожидается токен вида 123456:ABC… от @BotFather"),
});
export type TelegramTokenInput = z.infer<typeof TelegramTokenInputSchema>;

/** Ответ POST /api/notifications/telegram/pair: одноразовый код, который владелец пишет боту (`/start <код>`). */
export const TelegramPairSchema = z.object({
  code: z.string().min(1),
  bot: z.string().nullable(),
  /** Ссылка `https://t.me/<бот>?start=<код>` — открывает чат с ботом и сразу шлёт код. */
  link: z.string().nullable(),
  expires: DateTimeSecSchema,
});
export type TelegramPair = z.infer<typeof TelegramPairSchema>;

/** Настройки уведомлений (ключ `notifications` в таблице `settings`). */
export const NotificationSettingsSchema = z.object({
  rules: NotificationRulesSchema.default(() => NotificationRulesSchema.parse({})),
  /** Тихие часы: каналы кроме `app` молчат; null — выключены. */
  quiet_hours: QuietHoursSchema.nullable().default(null),
  /** Список id проектов; пусто — все проекты. */
  projects: z.array(z.number().int().positive()).default([]),
  /** Состояние Telegram — только в ответе GET; при записи настроек поле игнорируется. */
  telegram: TelegramStatusSchema.optional(),
});
export type NotificationSettings = z.infer<typeof NotificationSettingsSchema>;
export type NotificationSettingsInput = z.input<typeof NotificationSettingsSchema>;

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = NotificationSettingsSchema.parse({});

const IntFromString = z.string().regex(/^\d+$/).transform(Number);

/** Параметры запроса ленты GET /api/notifications. */
export const NotificationListQuerySchema = z.object({
  unread: z
    .enum(["0", "1", "true", "false"])
    .transform((v) => v === "1" || v === "true")
    .optional(),
  limit: IntFromString.pipe(z.number().int().min(1).max(200)).default(50),
  before: IntFromString.pipe(z.number().int().positive()).optional(),
  project: IntFromString.pipe(z.number().int().positive()).optional(),
});
export type NotificationListQuery = z.infer<typeof NotificationListQuerySchema>;

/** Страница ленты уведомлений. */
export const NotificationPageSchema = z.object({
  items: z.array(NotificationSchema),
  /** Курсор `before` (id последней записи); null — дальше нет. */
  next_before: z.number().int().nullable(),
});
export type NotificationPage = z.infer<typeof NotificationPageSchema>;

export const NotificationUnreadCountSchema = z.object({
  count: z.number().int().min(0),
});
export type NotificationUnreadCount = z.infer<typeof NotificationUnreadCountSchema>;

export const NotificationReadAllResultSchema = z.object({
  updated: z.number().int().min(0),
});
export type NotificationReadAllResult = z.infer<typeof NotificationReadAllResultSchema>;

/** Ответ POST /api/pair: одноразовый код входа с телефона. */
export const PhonePairSchema = z.object({
  code: z.string().min(1),
  /** Адрес `https://<машина>.<tailnet>.ts.net/pair/<код>` для QR; null — tailscale не найден или не настроен. */
  url: z.string().nullable(),
  expires: DateTimeSecSchema,
  /** Подсказка, если адреса нет (например, команда `tailscale serve --bg 4310`); null — адрес есть. */
  hint: z.string().nullable(),
});
export type PhonePair = z.infer<typeof PhonePairSchema>;

/** Вход с телефона, выданный по паре. */
export const PhoneSessionSchema = z.object({
  id: z.number().int().positive(),
  created: DateTimeSecSchema,
  last_seen: DateTimeSecSchema.nullable(),
  user_agent: z.string(),
});
export type PhoneSession = z.infer<typeof PhoneSessionSchema>;

export const PhoneSessionListSchema = z.object({ items: z.array(PhoneSessionSchema) });
export type PhoneSessionList = z.infer<typeof PhoneSessionListSchema>;

export const PhoneSessionRevokeResultSchema = z.object({ revoked: z.number().int().min(0) });
export type PhoneSessionRevokeResult = z.infer<typeof PhoneSessionRevokeResultSchema>;

const Base64UrlSchema = z.string().regex(/^[A-Za-z0-9_-]+={0,2}$/, "ожидается base64url");

/**
 * Службы push браузеров, на которые сервис готов слать запросы: Chrome/Edge/Android (FCM), Firefox (Mozilla),
 * Safari/iOS (Apple), Windows (WNS). Любой другой хост — отказ: иначе подписка заставит сервис стучаться куда угодно.
 */
const PUSH_SERVICE_HOSTS = ["fcm.googleapis.com", "push.services.mozilla.com", "push.apple.com", "notify.windows.com"];

/** Адрес подписки — https на порту по умолчанию у одной из известных служб push (или её поддомена). */
export function isPushServiceUrl(endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.port !== "" || u.username !== "" || u.password !== "") return false;
  const host = u.hostname.toLowerCase();
  return PUSH_SERVICE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/** Подписка браузера на web push (`PushSubscription.toJSON()`). */
export const PushSubscriptionInputSchema = z.object({
  endpoint: z
    .string()
    .url()
    .startsWith("https://", "адрес подписки — только https")
    .refine(isPushServiceUrl, "адрес подписки — не известная служба push (FCM, Mozilla, Apple, WNS)"),
  expirationTime: z.number().nullable().optional(),
  keys: z.object({ p256dh: Base64UrlSchema, auth: Base64UrlSchema }),
});
export type PushSubscriptionInput = z.infer<typeof PushSubscriptionInputSchema>;

/** Ответ GET /api/push/key: открытый ключ VAPID (base64url) для `applicationServerKey`. */
export const PushKeySchema = z.object({ public_key: z.string().min(1) });
export type PushKey = z.infer<typeof PushKeySchema>;

/** Ответ POST /api/push/subscribe: id подписки и сколько их всего. */
export const PushSubscribeResultSchema = z.object({ id: z.number().int().positive(), count: z.number().int().min(0) });
export type PushSubscribeResult = z.infer<typeof PushSubscribeResultSchema>;
