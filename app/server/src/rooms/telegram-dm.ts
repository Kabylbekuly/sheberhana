import type { DatabaseSync } from "node:sqlite";
import { OWNER_USER_ID } from "@sheberhana/shared";
import { createTelegramOutbox } from "./telegram-outbox.ts";
import type { OutboxApi, TelegramOutbox } from "./telegram-outbox.ts";
import { scrubOutgoing } from "./telegram-format.ts";

// Личные сообщения бота человеку (SPR-46-SERVER-REMINDERS): напоминания по срокам. Бот может писать в личку
// только тому, кто сам писал боту: признак — человек уже просил ссылку `/login` (она выдаётся только в личке,
// rooms/telegram-login.ts) — есть код входа или сессия. В личке chat_id = telegram_user_id.
// Отправка — через ту же очередь, что у групп (rooms/telegram-outbox.ts): ≤ 20 в минуту на чат, повтор при 429.

type Row = Record<string, unknown>;

/** Куда писать человеку в личку: telegram_user_id, если он включён, с Telegram и уже писал боту; иначе null. */
export function dmChatId(db: DatabaseSync, userId: number): number | null {
  const r = db
    .prepare(
      `SELECT u.telegram_user_id AS tg FROM users u
       WHERE u.id = ? AND u.disabled = 0 AND u.telegram_user_id IS NOT NULL
         AND (EXISTS (SELECT 1 FROM user_login_codes c WHERE c.user_id = u.id) OR EXISTS (SELECT 1 FROM user_sessions s WHERE s.user_id = u.id))`,
    )
    .get(userId) as Row | undefined;
  if (!r) return null;
  // владелец получает уведомления своим каналом (notify/telegram.ts), не личкой как человек
  if (userId === OWNER_USER_ID) return null;
  return Number(r.tg);
}

/** @username или имя человека для упоминания в группе. */
export function mentionOf(db: DatabaseSync, userId: number): string {
  const r = db.prepare("SELECT name, telegram_username FROM users WHERE id = ?").get(userId) as Row | undefined;
  if (!r) return `user:${userId}`;
  const un = typeof r.telegram_username === "string" && r.telegram_username.trim() !== "" ? r.telegram_username.trim().replace(/^@/, "") : null;
  return un ? `@${un}` : String(r.name);
}

export interface DmSender {
  /** Поставить в очередь личное сообщение; false — писать некому (бот не настроен или человек не писал боту). */
  send(userId: number, text: string): boolean;
  idle(): Promise<void>;
  dispose(): void;
}

export interface DmSenderOptions {
  db: DatabaseSync;
  /** Канал Telegram; нет или бот не настроен — личных сообщений нет. */
  api?: (OutboxApi & { status?(): { configured: boolean } }) | undefined;
  /** Что вырезать из исходящего текста (токены, пути). */
  scrub?: (() => { secrets?: string[]; home?: string }) | undefined;
  log?: ((msg: string) => void) | undefined;
  outbox?: TelegramOutbox | undefined;
}

export function createDmSender(opts: DmSenderOptions): DmSender {
  const { db, api } = opts;
  const log = (m: string) => opts.log?.(`telegram/личка: ${m}`);
  const outbox = api ? (opts.outbox ?? createTelegramOutbox({ api, log })) : undefined;
  return {
    send(userId, text) {
      if (!api || !outbox) return false;
      if (api.status && !api.status().configured) return false;
      const chatId = dmChatId(db, userId);
      if (chatId === null) return false;
      const body = scrubOutgoing(text, opts.scrub?.() ?? {});
      outbox.enqueue({
        chat_id: chatId,
        method: "sendMessage",
        body: () => ({ chat_id: chatId, text: body, link_preview_options: { is_disabled: true } }),
        what: `напоминание user:${userId}`,
        onFailed: (err) => log(`user:${userId}: ${err instanceof Error ? err.message : String(err)}`),
      });
      return true;
    },
    idle: () => outbox?.idle() ?? Promise.resolve(),
    dispose: () => outbox?.dispose(),
  };
}
