import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db/index.ts";
import { hashSessionToken, insertPairSession, listPairSessions, revokeAllPairSessions, touchPairSession } from "../src/db/pair.ts";
import { deletePushSubscription, listPushSubscriptions, savePushSubscription } from "../src/db/notifications.ts";

test("миграция phone_access: таблицы есть, в пустой базе пусто", () => {
  const db = openDb(":memory:");
  const names = (db.prepare("SELECT name FROM schema_migrations").all() as { name: string }[]).map((r) => r.name);
  assert.ok(names.includes("20261130-spr-37-server-phone_access"), names.join(", "));
  assert.deepEqual(listPairSessions(db), []);
  assert.deepEqual(listPushSubscriptions(db), []);
  assert.equal(revokeAllPairSessions(db, "2026-11-30 10:00:00"), 0);
});

test("сессии телефона: в базе только хеш, вход отмечает last_seen, отозванная и пустая — не пускают", () => {
  const db = openDb(":memory:");
  const s = insertPairSession(db, "secret-1", "2026-11-30 10:00:00", "x".repeat(500));
  assert.equal(s.last_seen, null);
  assert.equal(s.user_agent.length, 300);
  const raw = db.prepare("SELECT token_hash FROM pair_sessions").get() as { token_hash: string };
  assert.equal(raw.token_hash, hashSessionToken("secret-1"));
  assert.ok(!raw.token_hash.includes("secret-1"));
  assert.equal(touchPairSession(db, "secret-1", "2026-11-30 10:01:00")?.last_seen, "2026-11-30 10:01:00");
  assert.equal(listPairSessions(db)[0]!.last_seen, "2026-11-30 10:01:00");
  assert.equal(touchPairSession(db, "", "2026-11-30 10:01:00"), undefined);
  assert.equal(touchPairSession(db, "other", "2026-11-30 10:01:00"), undefined);
  assert.equal(revokeAllPairSessions(db, "2026-11-30 10:02:00"), 1);
  assert.equal(touchPairSession(db, "secret-1", "2026-11-30 10:03:00"), undefined);
  assert.equal(revokeAllPairSessions(db, "2026-11-30 10:04:00"), 0);
});

test("сессии телефона: старше срока сервер не пускает и не показывает в списке", () => {
  const db = openDb(":memory:");
  insertPairSession(db, "old", "2026-10-01 10:00:00", "");
  insertPairSession(db, "new", "2026-11-29 10:00:00", "");
  const cutoff = "2026-10-31 10:00:00";
  assert.equal(touchPairSession(db, "old", "2026-11-30 10:00:00", cutoff), undefined);
  assert.ok(touchPairSession(db, "new", "2026-11-30 10:00:00", cutoff));
  // граница: созданная ровно в момент границы уже не действует
  assert.equal(touchPairSession(db, "old", "2026-11-30 10:00:00", "2026-10-01 10:00:00"), undefined);
  assert.ok(touchPairSession(db, "old", "2026-11-30 10:00:00", "2026-10-01 09:59:59"));
  assert.equal(listPairSessions(db, cutoff).length, 1);
  assert.equal(listPairSessions(db).length, 2);
});

test("подписки push: повтор endpoint не плодит строки, удаление несуществующей — false", () => {
  const db = openDb(":memory:");
  savePushSubscription(db, { endpoint: "https://p.example/1", p256dh: "a", auth: "b" }, "2026-11-30 10:00:00");
  savePushSubscription(db, { endpoint: "https://p.example/1", p256dh: "c", auth: "d" }, "2026-11-30 11:00:00");
  const rows = listPushSubscriptions(db);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0]!.p256dh, rows[0]!.auth, rows[0]!.created], ["c", "d", "2026-11-30 10:00:00"]);
  assert.equal(deletePushSubscription(db, "https://p.example/nope"), false);
  assert.equal(deletePushSubscription(db, "https://p.example/1"), true);
});
