// вход с телефона по одноразовому QR: в базе только SHA-256 секрета куки, отзыв — отметка revoked;
// подписки браузеров на web push: endpoint уникален, повторная подписка обновляет ключи
export const sql = `CREATE TABLE pair_sessions (
  id INTEGER PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  last_seen TEXT,
  user_agent TEXT NOT NULL DEFAULT '',
  revoked TEXT
);
CREATE TABLE push_subscriptions (
  id INTEGER PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created TEXT NOT NULL -- YYYY-MM-DD HH:MM:SS
);`;
