import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db/index.ts";
import { createUser } from "../src/db/users.ts";
import type { TelegramRoomHook, TgUpdate } from "../src/notify/telegram.ts";
import { LOGIN_NO_SITE, LOGIN_UNKNOWN, loginReply, withLoginCommand } from "../src/rooms/telegram-login.ts";

// `/login` в личке бота поверх обработчика чатов проекта (SPR-46-SERVER-USER_LOGIN); Telegram — подставной.

const dm = (from: number, text: string): TgUpdate => ({
  update_id: 1,
  message: { message_id: 1, chat: { id: from, type: "private" }, from: { id: from }, text },
});

test("обёртка: /login отвечает сама, остальное — во внутренний обработчик; опрос нужен, если есть люди с Telegram", async () => {
  const db = openDb(":memory:");
  const passed: TgUpdate[] = [];
  const inner: TelegramRoomHook = { onRoomUpdate: async (u) => void passed.push(u), wantsPolling: () => false };
  const sent: string[] = [];
  const hook = withLoginCommand(inner, {
    db,
    siteUrl: "https://mac.tail1.ts.net",
    api: { callApi: async <T>(_m: string, b: Record<string, unknown>) => (sent.push(String(b.text)), {} as T) },
  });
  assert.equal(hook.wantsPolling?.(), false);
  const u = createUser(db, { name: "Аня", time: "2026-12-02 10:00:00" });
  db.prepare("UPDATE users SET telegram_user_id = 77 WHERE id = ?").run(u.id);
  assert.equal(hook.wantsPolling?.(), true);

  await hook.onRoomUpdate(dm(77, "/login@sheberhana_bot"));
  assert.match(sent[0]!, /^Аня, .*\nhttps:\/\/mac\.tail1\.ts\.net\/login\/[A-Za-z0-9_-]{43}\n/);
  await hook.onRoomUpdate(dm(77, "/join abc"));
  await hook.onRoomUpdate(dm(77, "/login extra"));
  assert.equal(passed.length, 2);
  assert.equal(sent.length, 1);
});

test("ответ: владелец и неизвестный — без ссылки; нет адреса сайта — подсказка; ошибка отправки не роняет опрос", async () => {
  const db = openDb(":memory:");
  db.prepare("UPDATE users SET telegram_user_id = 1 WHERE id = 1").run();
  assert.equal(loginReply({ db, api: { callApi: async () => ({}) as never } }, 1), LOGIN_UNKNOWN);
  const u = createUser(db, { name: "Боря", time: "2026-12-02 10:00:00" });
  db.prepare("UPDATE users SET telegram_user_id = 2 WHERE id = ?").run(u.id);
  assert.equal(loginReply({ db, api: { callApi: async () => ({}) as never } }, 2), LOGIN_NO_SITE);
  assert.match(LOGIN_NO_SITE, /Владелец ещё не открыл сайт для людей — вход появится, когда он задаст адрес/);
  const logs: string[] = [];
  const hook = withLoginCommand(null, {
    db,
    siteUrl: "https://x.ts.net",
    api: {
      callApi: async () => {
        throw new Error("https://api.telegram.org/bot123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAA/sendMessage упал");
      },
    },
    log: (m) => logs.push(m),
  });
  await hook.onRoomUpdate(dm(2, "/login"));
  assert.equal(logs.length, 1);
  assert.ok(!logs[0]!.includes("AAAAAAAA"), logs[0]);
});

test("локальный или пустой адрес сайта: бот не шлёт ссылку входа и не создаёт код, а шлёт объяснение", async () => {
  const db = openDb(":memory:");
  const u = createUser(db, { name: "Вера", time: "2026-12-02 10:00:00" });
  db.prepare("UPDATE users SET telegram_user_id = 88 WHERE id = ?").run(u.id);

  for (const siteUrl of [undefined, "", "http://127.0.0.1:4310", "http://localhost:4310", "http://[::1]:4310"]) {
    const sent: string[] = [];
    const hook = withLoginCommand(null, {
      db,
      siteUrl,
      api: { callApi: async <T>(_m: string, b: Record<string, unknown>) => (sent.push(String(b.text)), {} as T) },
    });
    await hook.onRoomUpdate(dm(88, "/login"));
    assert.equal(sent.length, 1, `siteUrl=${String(siteUrl)}`);
    assert.equal(sent[0], LOGIN_NO_SITE);
    assert.ok(!sent[0]!.includes("/login/"), sent[0]);
    assert.ok(!sent[0]!.includes("127.0.0.1"), sent[0]);
  }
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM user_login_codes WHERE user_id = ?").get(u.id) as { n: number }).n, 0);

  // с адресом tailnet ссылка строится как раньше
  const sentOk: string[] = [];
  const hookOk = withLoginCommand(null, {
    db,
    siteUrl: "https://mac.tail1234.ts.net/",
    api: { callApi: async <T>(_m: string, b: Record<string, unknown>) => (sentOk.push(String(b.text)), {} as T) },
  });
  await hookOk.onRoomUpdate(dm(88, "/login"));
  assert.match(sentOk[0]!, /^Вера, .*\nhttps:\/\/mac\.tail1234\.ts\.net\/login\/[A-Za-z0-9_-]{43}\n/);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM user_login_codes WHERE user_id = ?").get(u.id) as { n: number }).n, 1);
});
