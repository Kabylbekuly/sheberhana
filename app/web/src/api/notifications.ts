import {
  NotificationPageSchema,
  NotificationReadAllResultSchema,
  NotificationSchema,
  NotificationSettingsSchema,
  NotificationUnreadCountSchema,
  PhonePairSchema,
  PhoneSessionListSchema,
  PhoneSessionRevokeResultSchema,
  PushKeySchema,
  PushSubscribeResultSchema,
  TelegramPairSchema,
  TelegramStatusSchema,
} from "@sheberhana/shared";
import type {
  Notification,
  NotificationPage,
  NotificationReadAllResult,
  NotificationSettings,
  NotificationSettingsInput,
  NotificationUnreadCount,
  PhonePair,
  PhoneSessionList,
  PhoneSessionRevokeResult,
  PushKey,
  PushSubscribeResult,
  PushSubscriptionInput,
  TelegramPair,
  TelegramStatus,
} from "@sheberhana/shared";
import { obj, request } from "./client.ts";

// --- уведомления

/** Параметры ленты уведомлений; в строку запроса попадают только заданные. */
export interface NotificationFilters {
  unread?: boolean;
  limit?: number;
  before?: number;
  project?: number;
}

export function listNotifications(q: NotificationFilters = {}): Promise<NotificationPage> {
  const params: string[] = [];
  if (q.unread) params.push("unread=1");
  if (q.limit !== undefined) params.push(`limit=${q.limit}`);
  if (q.before !== undefined) params.push(`before=${q.before}`);
  if (q.project !== undefined) params.push(`project=${q.project}`);
  return request(NotificationPageSchema, "GET", `/api/notifications${params.length ? `?${params.join("&")}` : ""}`);
}
/** Число непрочитанных; без проекта — по всем. */
export const unreadCount = (project?: number): Promise<NotificationUnreadCount> =>
  request(
    NotificationUnreadCountSchema,
    "GET",
    `/api/notifications/unread-count${project === undefined ? "" : `?project=${project}`}`,
  );
export const markRead = (id: number): Promise<Notification> =>
  request(NotificationSchema, "POST", `/api/notifications/${id}/read`, {});
export const markAllRead = (project?: number): Promise<NotificationReadAllResult> =>
  request(NotificationReadAllResultSchema, "POST", "/api/notifications/read-all", project === undefined ? {} : { project_id: project });
export const getNotificationSettings = (): Promise<NotificationSettings> =>
  request(NotificationSettingsSchema, "GET", "/api/notifications/settings");
export const putNotificationSettings = (body: NotificationSettingsInput): Promise<NotificationSettings> =>
  request(NotificationSettingsSchema, "PUT", "/api/notifications/settings", body);
/** Токен бота уходит на сервер и там остаётся: в ответе — только состояние канала. */
export const setTelegramToken = (token: string): Promise<TelegramStatus> =>
  request(TelegramStatusSchema, "PUT", "/api/notifications/telegram", { token });
/** Одноразовый код привязки: владелец пишет боту `/start <код>`. */
export const pairTelegram = (): Promise<TelegramPair> =>
  request(TelegramPairSchema, "POST", "/api/notifications/telegram/pair", {});
/** Пробное сообщение в привязанный чат. */
export const testTelegram = (): Promise<TelegramStatus> =>
  request(TelegramStatusSchema, "POST", "/api/notifications/telegram/test", {});
export const removeTelegram = (): Promise<TelegramStatus> =>
  request(TelegramStatusSchema, "DELETE", "/api/notifications/telegram");

// --- телефон: вход по QR и web push

const RemovedSchema = obj<{ removed: boolean }>({
  removed: {
    parse(x) {
      if (typeof x !== "boolean") throw new Error("ожидался boolean");
      return x;
    },
  },
});

/** Выдать одноразовый код и адрес входа с телефона (для QR). */
export const createPhonePair = (): Promise<PhonePair> => request(PhonePairSchema, "POST", "/api/pair", {});
/** Список действующих входов с телефона. */
export const listPhoneSessions = (): Promise<PhoneSessionList> => request(PhoneSessionListSchema, "GET", "/api/pair/sessions");
/** Отозвать все входы с телефона и сбросить неиспользованные коды. */
export const revokePhoneSessions = (): Promise<PhoneSessionRevokeResult> =>
  request(PhoneSessionRevokeResultSchema, "DELETE", "/api/pair/sessions");
/** Открытый ключ VAPID для подписки браузера на web push. */
export const getPushKey = (): Promise<PushKey> => request(PushKeySchema, "GET", "/api/push/key");
/** Сохранить подписку браузера (`PushSubscription.toJSON()`). */
export const subscribePush = (sub: PushSubscriptionInput): Promise<PushSubscribeResult> =>
  request(PushSubscribeResultSchema, "POST", "/api/push/subscribe", sub);
/** Удалить подписку браузера на сервисе. */
export const unsubscribePush = (endpoint: string): Promise<{ removed: boolean }> =>
  request(RemovedSchema, "DELETE", "/api/push/subscribe", { endpoint });

export const notificationsKeys = {
  /** Все ключи уведомлений начинаются с `notifications`. Последние записи для колокольчика в шапке. */
  notificationsRecent: () => ["notifications", "recent"] as const,
  /** Лента «Все уведомления» (страницы по `before`). */
  notificationsFeed: (unread: boolean) => ["notifications", "feed", unread] as const,
  notificationsUnread: () => ["notifications", "unread"] as const,
  notificationSettings: () => ["notifications", "settings"] as const,
  phoneSessions: () => ["notifications", "phone-sessions"] as const,
};
