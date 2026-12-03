import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_NOTIFICATION_RULES,
  DEFAULT_NOTIFICATION_SETTINGS,
  NOTIFICATION_KINDS,
  NOTIFICATION_KIND_LABEL,
  NotificationKindSchema,
  NotificationListQuerySchema,
  NotificationPageSchema,
  NotificationSchema,
  NotificationSettingsSchema,
  QuietHoursSchema,
  DEFAULT_TELEGRAM_STATUS,
  TelegramPairSchema,
  TelegramStatusSchema,
  TelegramTokenInputSchema,
  PushSubscriptionInputSchema,
  isPushServiceUrl,
} from "../src/index.ts";

test("isPushServiceUrl: только https известных служб push; внутренние и чужие хосты — отказ", () => {
  for (const u of [
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/xyz",
    "https://web.push.apple.com/QH1",
    "https://wns2-par02p.notify.windows.com/w/?token=1",
  ]) assert.ok(isPushServiceUrl(u), u);
  for (const u of [
    "http://fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com:8443/x",
    "https://127.0.0.1/x",
    "https://localhost/x",
    "https://evil-fcm.googleapis.com.example.com/x",
    "https://notfcm.googleapis.com.evil/x",
    "https://user:pw@fcm.googleapis.com/x",
    "https://example.com/push",
    "not a url",
  ]) assert.ok(!isPushServiceUrl(u), u);
  const keys = { p256dh: "BAAA", auth: "AAAA" };
  assert.ok(PushSubscriptionInputSchema.safeParse({ endpoint: "https://fcm.googleapis.com/fcm/send/1", keys }).success);
  assert.ok(!PushSubscriptionInputSchema.safeParse({ endpoint: "https://10.0.0.5/push", keys }).success);
});

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.ok(schema.safeParse(v).success);
const bad = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.ok(!schema.safeParse(v).success);

test("NotificationKindSchema: все 8 видов", () => {
  assert.deepEqual(NOTIFICATION_KINDS, [
    "hold_question",
    "failed",
    "ready_to_accept",
    "merged",
    "quota_warn",
    "runners_idle",
    "orchestra_waiting",
    "room_digest",
  ]);
  assert.equal(NOTIFICATION_KIND_LABEL.room_digest, "Сводка чата");
  for (const kind of NOTIFICATION_KINDS) assert.ok(NOTIFICATION_KIND_LABEL[kind], `подпись ${kind}`);
  for (const kind of NOTIFICATION_KINDS) ok(NotificationKindSchema, kind);
  bad(NotificationKindSchema, "unknown");
  bad(NotificationKindSchema, "");
});

test("NotificationSchema: обязательные и необязательные поля", () => {
  const base = {
    id: 1,
    kind: "hold_question",
    project_id: 2,
    title: "Вопрос агента",
    text: "Уточните формат",
    url: "/p/2/tasks/SPR-32-SERVER-X",
    time: "2026-11-28 10:00:00",
    read: false,
  };
  ok(NotificationSchema, base);
  ok(NotificationSchema, { ...base, task_id: "SPR-32-SERVER-X", channels: ["app", "browser"] });
  bad(NotificationSchema, { ...base, time: "2026-11-28 10:00" });
  bad(NotificationSchema, { ...base, kind: "nope" });
  bad(NotificationSchema, { ...base, read: 0 });
  bad(NotificationSchema, { ...base, channels: ["sms"] });
  bad(NotificationSchema, { ...base, task_id: "" });
});

test("NotificationSettingsSchema: значения по умолчанию и проверка полей", () => {
  const def = NotificationSettingsSchema.parse({});
  assert.deepEqual(def, DEFAULT_NOTIFICATION_SETTINGS);
  assert.deepEqual(def.rules, DEFAULT_NOTIFICATION_RULES);
  assert.equal(def.quiet_hours, null);
  assert.deepEqual(def.projects, []);

  // app везде, browser у hold_question, failed, ready_to_accept; telegram только у room_digest
  for (const kind of NOTIFICATION_KINDS) {
    assert.equal(def.rules[kind].app, true, `${kind}.app`);
    assert.equal(def.rules[kind].telegram, kind === "room_digest", `${kind}.telegram`);
  }
  assert.deepEqual(def.rules.room_digest, { app: true, browser: false, telegram: true });
  assert.equal(def.rules.hold_question.browser, true);
  assert.equal(def.rules.failed.browser, true);
  assert.equal(def.rules.ready_to_accept.browser, true);
  assert.equal(def.rules.merged.browser, false);
  assert.equal(def.rules.quota_warn.browser, false);
  assert.equal(def.rules.runners_idle.browser, false);
  assert.equal(def.rules.orchestra_waiting.browser, false);

  ok(QuietHoursSchema, { from: "23:00", to: "08:00" });
  ok(QuietHoursSchema, { from: "00:00", to: "23:59" });
  bad(QuietHoursSchema, { from: "24:00", to: "08:00" });
  bad(QuietHoursSchema, { from: "23:60", to: "08:00" });
  bad(QuietHoursSchema, { from: "9:00", to: "10:00" });

  ok(NotificationSettingsSchema, {
    ...def,
    quiet_hours: { from: "22:30", to: "07:30" },
    projects: [1, 3],
  });
  bad(NotificationSettingsSchema, { ...def, projects: [0] });
  bad(NotificationSettingsSchema, { ...def, projects: [-1] });
  bad(NotificationSettingsSchema, { rules: { merged: { app: false } } });
});

test("NotificationSettingsSchema: старые настройки без room_digest — правило по умолчанию, свои правила не теряются", () => {
  const saved = {
    rules: {
      hold_question: { app: true, browser: false, telegram: true },
      failed: { app: true, browser: true, telegram: false },
      ready_to_accept: { app: true, browser: false, telegram: false },
      merged: { app: true, browser: false, telegram: false },
      quota_warn: { app: true, browser: false, telegram: false },
      runners_idle: { app: true, browser: false, telegram: false },
      orchestra_waiting: { app: true, browser: false, telegram: false },
    },
    quiet_hours: { from: "23:00", to: "08:00" },
    projects: [],
  };
  const s = NotificationSettingsSchema.parse(saved);
  assert.deepEqual(s.rules.room_digest, { app: true, browser: false, telegram: true });
  assert.deepEqual(s.rules.hold_question, { app: true, browser: false, telegram: true });
  assert.deepEqual(s.rules.ready_to_accept, { app: true, browser: false, telegram: false });

  // своё правило сводки сохраняется, без ключа одного канала — его значение по умолчанию
  const off = NotificationSettingsSchema.parse({ rules: { room_digest: { app: true, telegram: false } } });
  assert.deepEqual(off.rules.room_digest, { app: true, browser: false, telegram: false });
  const on = NotificationSettingsSchema.parse({ rules: { room_digest: { browser: true } } });
  assert.deepEqual(on.rules.room_digest, { app: true, browser: true, telegram: false });
});

test("NotificationListQuerySchema и NotificationPageSchema", () => {
  const q1 = NotificationListQuerySchema.parse({});
  assert.equal(q1.limit, 50);
  assert.equal(q1.unread, undefined);
  assert.equal(q1.before, undefined);

  const q2 = NotificationListQuerySchema.parse({ unread: "1", limit: "25", before: "100", project: "2" });
  assert.deepEqual(q2, { unread: true, limit: 25, before: 100, project: 2 });

  assert.equal(NotificationListQuerySchema.parse({ unread: "0" }).unread, false);
  bad(NotificationListQuerySchema, { limit: "0" });
  bad(NotificationListQuerySchema, { limit: "201" });
  bad(NotificationListQuerySchema, { before: "abc" });
  bad(NotificationListQuerySchema, { unread: "yes" });

  ok(NotificationPageSchema, { items: [], next_before: null });
  ok(NotificationPageSchema, { items: [], next_before: 12 });
});

test("Telegram: статус, токен, код привязки; telegram в настройках необязателен", () => {
  ok(TelegramStatusSchema, DEFAULT_TELEGRAM_STATUS);
  ok(TelegramStatusSchema, {
    configured: true,
    bot: "sheber_bot",
    paired: true,
    pairing: false,
    last_error: "отправка: Forbidden",
    last_error_at: "2026-11-28 10:00:00",
  });
  bad(TelegramStatusSchema, { configured: true });

  assert.equal(TelegramTokenInputSchema.parse({ token: " 123:AA-b_c " }).token, "123:AA-b_c");
  bad(TelegramTokenInputSchema, { token: "" });
  bad(TelegramTokenInputSchema, { token: "без двоеточия" });
  bad(TelegramTokenInputSchema, { token: "123:с пробелом" });

  ok(TelegramPairSchema, { code: "ab12cd34", bot: "sheber_bot", link: "https://t.me/sheber_bot?start=ab12cd34", expires: "2026-11-28 10:10:00" });
  ok(TelegramPairSchema, { code: "ab12cd34", bot: null, link: null, expires: "2026-11-28 10:10:00" });

  // старые настройки без telegram читаются как раньше
  assert.equal(NotificationSettingsSchema.parse({}).telegram, undefined);
  assert.deepEqual(
    NotificationSettingsSchema.parse({ telegram: DEFAULT_TELEGRAM_STATUS }).telegram,
    DEFAULT_TELEGRAM_STATUS,
  );
});
