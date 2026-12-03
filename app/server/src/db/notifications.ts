import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  NotificationChannelSchema,
  NotificationPageSchema,
  NotificationSchema,
  NotificationSettingsSchema,
} from "@sheberhana/shared";
import type {
  Notification,
  NotificationChannel,
  NotificationKind,
  NotificationPage,
  NotificationSettings,
  NotificationSettingsInput,
} from "@sheberhana/shared";
import { getSetting, setSetting } from "./settings.ts";

const SETTINGS_KEY = "notifications";

type Row = Record<string, unknown>;
type SqlValue = string | number | null;

export interface NewNotification {
  kind: NotificationKind;
  project_id: number;
  task_id?: string | null;
  title: string;
  text: string;
  url: string;
  time: string;
  channels: NotificationChannel[];
}

function parseChannels(raw: unknown): NotificationChannel[] {
  if (typeof raw !== "string" || raw === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    const res = NotificationChannelSchema.array().safeParse(parsed);
    return res.success ? res.data : [];
  } catch {
    return [];
  }
}

function toNotification(row: Row): Notification {
  const obj: Record<string, unknown> = {
    id: row.id,
    kind: row.kind,
    project_id: row.project_id,
    title: row.title,
    text: row.text,
    url: row.url,
    time: row.time,
    read: row.read === 1,
    channels: parseChannels(row.channels),
  };
  if (typeof row.task_id === "string" && row.task_id !== "") obj.task_id = row.task_id;
  return NotificationSchema.parse(obj);
}

export function insertNotification(db: DatabaseSync, data: NewNotification): Notification {
  const channels = NotificationChannelSchema.array().parse(data.channels);
  const res = db
    .prepare(
      `INSERT INTO notifications (kind, project_id, task_id, title, text, url, time, read, channels)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(
      data.kind,
      data.project_id,
      data.task_id ?? null,
      data.title,
      data.text,
      data.url,
      data.time,
      JSON.stringify(channels),
    );
  return getNotification(db, Number(res.lastInsertRowid))!;
}

export function getNotification(db: DatabaseSync, id: number): Notification | undefined {
  const row = db.prepare("SELECT * FROM notifications WHERE id = ?").get(id);
  return row ? toNotification(row) : undefined;
}

export interface ListNotificationsFilter {
  unread?: boolean | undefined;
  limit?: number | undefined;
  before?: number | undefined;
  project_id?: number | undefined;
}

/** Лента уведомлений от новых к старым (курсор `before` — id записи). */
export function listNotifications(db: DatabaseSync, filter: ListNotificationsFilter = {}): NotificationPage {
  const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
  const where: string[] = [];
  const params: SqlValue[] = [];
  if (filter.unread) where.push("read = 0");
  if (filter.before !== undefined) {
    where.push("id < ?");
    params.push(filter.before);
  }
  if (filter.project_id !== undefined) {
    where.push("project_id = ?");
    params.push(filter.project_id);
  }
  let sql = "SELECT * FROM notifications";
  if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
  sql += " ORDER BY id DESC LIMIT ?";
  params.push(limit + 1);

  const rows = db.prepare(sql).all(...params);
  const hasMore = rows.length > limit;
  const items = (hasMore ? rows.slice(0, limit) : rows).map(toNotification);
  const next_before = hasMore && items.length > 0 ? items[items.length - 1]!.id : null;
  return NotificationPageSchema.parse({ items, next_before });
}

export function markNotificationRead(db: DatabaseSync, id: number): Notification | undefined {
  const res = db.prepare("UPDATE notifications SET read = 1 WHERE id = ?").run(id);
  if (Number(res.changes) === 0) return undefined;
  return getNotification(db, id);
}

export function markAllNotificationsRead(db: DatabaseSync, projectId?: number): number {
  const res =
    projectId !== undefined
      ? db.prepare("UPDATE notifications SET read = 1 WHERE read = 0 AND project_id = ?").run(projectId)
      : db.prepare("UPDATE notifications SET read = 1 WHERE read = 0").run();
  return Number(res.changes);
}

export function unreadNotificationCount(db: DatabaseSync, projectId?: number): number {
  const row = (
    projectId !== undefined
      ? db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE read = 0 AND project_id = ?").get(projectId)
      : db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE read = 0").get()
  ) as { n: number | bigint } | undefined;
  return Number(row?.n ?? 0);
}

/** Настройки уведомлений; нет записи или битый JSON — значения по умолчанию. */
export function getNotificationSettings(db: DatabaseSync): NotificationSettings {
  const raw = getSetting(db, SETTINGS_KEY);
  if (raw === undefined) return NotificationSettingsSchema.parse(DEFAULT_NOTIFICATION_SETTINGS);
  try {
    const parsed = NotificationSettingsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : NotificationSettingsSchema.parse(DEFAULT_NOTIFICATION_SETTINGS);
  } catch {
    return NotificationSettingsSchema.parse(DEFAULT_NOTIFICATION_SETTINGS);
  }
}

/** Подписка браузера на web push, как она лежит в базе. */
export interface PushSubscriptionRow {
  id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  created: string;
}

/** Сохранить подписку; тот же endpoint — обновить ключи (браузер переподписался). */
export function savePushSubscription(
  db: DatabaseSync,
  sub: { endpoint: string; p256dh: string; auth: string },
  created: string,
): PushSubscriptionRow {
  db.prepare(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth, created) VALUES (?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`,
  ).run(sub.endpoint, sub.p256dh, sub.auth, created);
  return db.prepare("SELECT * FROM push_subscriptions WHERE endpoint = ?").get(sub.endpoint) as unknown as PushSubscriptionRow;
}

export function listPushSubscriptions(db: DatabaseSync): PushSubscriptionRow[] {
  return db.prepare("SELECT * FROM push_subscriptions ORDER BY id").all() as unknown as PushSubscriptionRow[];
}

/** Удалить подписку по endpoint (отписка браузера или ответ 404/410 службы push). */
export function deletePushSubscription(db: DatabaseSync, endpoint: string): boolean {
  return Number(db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint).changes) > 0;
}

export function setNotificationSettings(db: DatabaseSync, input: NotificationSettingsInput): NotificationSettings {
  const valid = NotificationSettingsSchema.parse(input);
  setSetting(db, SETTINGS_KEY, JSON.stringify(valid));
  return valid;
}
