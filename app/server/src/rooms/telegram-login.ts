import type { DatabaseSync } from "node:sqlite";
import { OWNER_USER_ID } from "@sheberhana/shared";
import { issueLoginCode, LOGIN_CODE_TTL_MS } from "../auth/sessions.ts";
import { userByTelegram } from "../db/users.ts";
import type { TelegramRoomHook, TgMessage, TgUpdate } from "../notify/telegram.ts";
import { scrubToken } from "../notify/telegram.ts";
import { publicSiteUrl } from "../overview/site-url.ts";

// `/login` в личке бота (SPR-46-SERVER-USER_LOGIN): человек, которого бот знает по `/join` (users.telegram_user_id),
// получает одноразовую ссылку на сайт на 10 минут. Неизвестному и отключённому — «попросите владельца добавить вас»,
// ссылки нет. Обёртка над обработчиком чатов проекта (rooms/telegram-router.ts): остальное уходит в него как есть.

const LOGIN_RE = /^\/login(?:@\w+)?\s*$/;

export const LOGIN_UNKNOWN = "Вас нет среди участников sheberhana — попросите владельца добавить вас.";
export const LOGIN_NO_SITE = "Владелец ещё не открыл сайт для людей — вход появится, когда он задаст адрес.";

export interface TelegramLoginDeps {
  db: DatabaseSync;
  api: { callApi<T>(method: string, body: Record<string, unknown>): Promise<T> };
  /** Адрес сайта для ссылки (SHEBERHANA_SITE_URL); нет или локальный — ссылки нет, ответ с объяснением. */
  siteUrl?: string | undefined;
  now?: () => number;
  log?: (msg: string) => void;
}

const isPrivate = (msg: TgMessage) => msg.chat?.type === "private" || (msg.chat?.type === undefined && (msg.chat?.id ?? 0) > 0);

/** Ответ на `/login` от человека Telegram с этим id: текст сообщения (со ссылкой или отказом). */
export function loginReply(deps: TelegramLoginDeps, telegramUserId: number): string {
  const user = userByTelegram(deps.db, telegramUserId);
  if (!user || user.disabled || user.id === OWNER_USER_ID) return LOGIN_UNKNOWN;
  const site = publicSiteUrl(deps.siteUrl);
  if (!site) return LOGIN_NO_SITE;
  const { code } = issueLoginCode(deps.db, user.id, (deps.now ?? Date.now)());
  const min = Math.round(LOGIN_CODE_TTL_MS / 60000);
  return `${user.name}, ваша ссылка для входа на сайт sheberhana (действует ${min} минут, один раз):\n${site}/login/${code}\nНикому её не пересылайте.`;
}

/** Есть ли люди, которым может понадобиться `/login` (включённые, с Telegram, кроме владельца). */
function anyLoginUsers(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 FROM users WHERE telegram_user_id IS NOT NULL AND disabled = 0 AND id <> ? LIMIT 1").get(OWNER_USER_ID) !== undefined;
}

/** Обработчик чатов проекта с командой `/login` в личке; inner — роутер чатов проекта (или null). */
export function withLoginCommand(inner: TelegramRoomHook | null, deps: TelegramLoginDeps): TelegramRoomHook {
  const log = (m: string) => deps.log?.(scrubToken(`telegram/вход: ${m}`));
  return {
    async onRoomUpdate(u: TgUpdate): Promise<void> {
      const msg = u.message;
      if (msg?.chat && msg.from && !msg.from.is_bot && isPrivate(msg) && LOGIN_RE.test((msg.text ?? "").trim())) {
        const text = loginReply(deps, msg.from.id);
        try {
          await deps.api.callApi("sendMessage", { chat_id: msg.chat.id, text, link_preview_options: { is_disabled: true } });
        } catch (err) {
          log(`ответ не отправлен: ${err instanceof Error ? err.message : String(err)}`);
        }
        return;
      }
      if (inner) await inner.onRoomUpdate(u);
    },
    wantsPolling: () => (inner?.wantsPolling?.() ?? false) || anyLoginUsers(deps.db),
  };
}
