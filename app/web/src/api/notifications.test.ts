import { afterEach, expect, test, vi } from "vitest";
import * as api from "./notifications.ts";
import { qk } from "./index.ts";
import { json, mockApi } from "../test/helpers.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("уведомления: адреса, тела, разбор ответов и ключи запросов", async () => {
  const n = {
    id: 3,
    kind: "failed",
    project_id: 1,
    title: "Сбой",
    text: "",
    url: "/p/1",
    time: "2026-11-28 10:00:00",
    read: true,
  };
  const { calls } = mockApi({
    "GET /api/notifications": { items: [n], next_before: null },
    "GET /api/notifications/unread-count": { count: 2 },
    "POST /api/notifications/3/read": n,
    "POST /api/notifications/read-all": { updated: 2 },
    "GET /api/notifications/settings": {},
    "PUT /api/notifications/settings": (req: Request) => req.json().then((b) => json(b)),
  });
  expect((await api.listNotifications()).items).toHaveLength(1);
  await api.listNotifications({ unread: true, limit: 20, before: 9, project: 2 });
  await api.listNotifications({ unread: false });
  expect(await api.unreadCount()).toEqual({ count: 2 });
  await api.unreadCount(4);
  expect((await api.markRead(3)).read).toBe(true);
  expect(await api.markAllRead()).toEqual({ updated: 2 });
  await api.markAllRead(5);
  // пустые настройки читаются со значениями по умолчанию
  const s = await api.getNotificationSettings();
  expect(s.rules.hold_question.browser).toBe(true);
  expect(s.quiet_hours).toBeNull();
  const saved = await api.putNotificationSettings({ ...s, quiet_hours: { from: "23:00", to: "08:00" } });
  expect(saved.quiet_hours).toEqual({ from: "23:00", to: "08:00" });

  const urls = calls.map((c) => `${c.method} ${c.url}`);
  expect(urls).toContain("GET /api/notifications");
  expect(urls).toContain("GET /api/notifications?unread=1&limit=20&before=9&project=2");
  expect(urls.filter((u) => u === "GET /api/notifications")).toHaveLength(2);
  expect(urls).toContain("GET /api/notifications/unread-count?project=4");
  const readAll = calls.filter((c) => c.url === "/api/notifications/read-all").map((c) => c.body);
  expect(readAll).toEqual([{}, { project_id: 5 }]);

  mockApi({ "GET /api/notifications/unread-count": { count: -1 } });
  await expect(api.unreadCount()).rejects.toThrow();

  // Telegram: токен уходит только в теле PUT, в ответах — состояние без токена
  const tg = { configured: true, bot: "sheber_bot", paired: false, pairing: false, last_error: null, last_error_at: null };
  const pair = { code: "ab12cd34", bot: "sheber_bot", link: "https://t.me/sheber_bot?start=ab12cd34", expires: "2026-11-28 10:10:00" };
  const t = mockApi({
    "PUT /api/notifications/telegram": tg,
    "POST /api/notifications/telegram/pair": pair,
    "POST /api/notifications/telegram/test": { ...tg, paired: true },
    "DELETE /api/notifications/telegram": { ...tg, configured: false, bot: null },
  });
  expect(await api.setTelegramToken("123:AA-b_c")).toEqual(tg);
  expect(await api.pairTelegram()).toEqual(pair);
  expect((await api.testTelegram()).paired).toBe(true);
  expect((await api.removeTelegram()).configured).toBe(false);
  expect(t.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
    "PUT /api/notifications/telegram",
    "POST /api/notifications/telegram/pair",
    "POST /api/notifications/telegram/test",
    "DELETE /api/notifications/telegram",
  ]);
  expect(t.calls[0]!.body).toEqual({ token: "123:AA-b_c" });
  mockApi({ "POST /api/notifications/telegram/pair": { code: "" } });
  await expect(api.pairTelegram()).rejects.toThrow();

  // Телефон: пара, сессии и web push
  const phonePair = { code: "c1", url: "https://m.t.ts.net/pair/c1", expires: "2026-11-30 10:05:00", hint: null };
  const phoneSessions = { items: [{ id: 1, created: "2026-11-30 10:00:00", last_seen: null, user_agent: "iPhone" }] };
  const sub = {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    expirationTime: null,
    keys: { p256dh: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U", auth: "tBHItJI5svbpez7KI4CCXg" },
  };
  const p = mockApi({
    "POST /api/pair": phonePair,
    "GET /api/pair/sessions": phoneSessions,
    "DELETE /api/pair/sessions": { revoked: 1 },
    "GET /api/push/key": { public_key: "VAPID_KEY" },
    "POST /api/push/subscribe": { id: 2, count: 1 },
    "DELETE /api/push/subscribe": { removed: true },
  });
  expect(await api.createPhonePair()).toEqual(phonePair);
  expect(await api.listPhoneSessions()).toEqual(phoneSessions);
  expect(await api.revokePhoneSessions()).toEqual({ revoked: 1 });
  expect(await api.getPushKey()).toEqual({ public_key: "VAPID_KEY" });
  expect(await api.subscribePush(sub)).toEqual({ id: 2, count: 1 });
  expect(await api.unsubscribePush(sub.endpoint)).toEqual({ removed: true });
  expect(p.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
    "POST /api/pair",
    "GET /api/pair/sessions",
    "DELETE /api/pair/sessions",
    "GET /api/push/key",
    "POST /api/push/subscribe",
    "DELETE /api/push/subscribe",
  ]);
  expect(p.calls[4]!.body).toEqual(sub);
  expect(p.calls[5]!.body).toEqual({ endpoint: sub.endpoint });

  for (const key of [
    qk.notificationsRecent(),
    qk.notificationsFeed(true),
    qk.notificationsUnread(),
    qk.notificationSettings(),
    qk.phoneSessions(),
  ]) {
    expect(key[0]).toBe("notifications");
  }
});
