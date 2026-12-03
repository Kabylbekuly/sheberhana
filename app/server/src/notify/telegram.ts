import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { TelegramStatusSchema } from "@sheberhana/shared";
import type { MergeResult, Notification, NotificationChannels, Runner, TelegramPair, TelegramStatus } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getSetting, setSetting } from "../db/settings.ts";
import type { NotificationChannelSink } from "./channels.ts";
import type { JevClient } from "../routing/jev.ts";
import { createTelegramAnswers } from "./telegram-answers.ts";
import * as api from "./telegram-api.ts";
import { errText } from "./telegram-api.ts";
import type { TelegramIdentity, TelegramRoomHook, TgUpdate } from "./telegram-api.ts";
import { formatNotification, keyboardFor, statusText } from "./telegram-text.ts";
import type { VoiceOptions } from "./voice.ts";

export { scrubToken } from "./telegram-api.ts";
export type { TelegramIdentity, TelegramRoomHook, TgCallbackQuery, TgChat, TgMessage, TgUpdate, TgUser, TgVoice } from "./telegram-api.ts";
export { ANSWER_HINT, OPTIONS_HINT } from "./telegram-text.ts";
export { TG_HOLD_REASON } from "./telegram-answers.ts";

// Канал Telegram: отправка уведомлений и приём ответов на вопросы задач.
// Токен бота — только в файле `<SHEBERHANA_HOME>/telegram-token` (0600); id чата и состояние — настройка `telegram` в `settings`.
// Входящие — длинный опрос getUpdates (сервис за NAT, вебхука нет).

const SETTINGS_KEY = "telegram";
const PAIR_TTL_MS = 10 * 60 * 1000;
const QUESTIONS_MAX = 200;
const RETRY_MAX_MS = 60_000;

const MsgRefSchema = z.object({ message_id: z.number().int(), project_id: z.number().int(), task_id: z.string() });

const StateSchema = z.object({
  bot_id: z.number().int().nullable().default(null),
  bot: z.string().nullable().default(null),
  chat_id: z.number().int().nullable().default(null),
  /** Кто прислал `/start <код>` привязки — владелец в Telegram (участник групп чата проекта). */
  owner_user_id: z.number().int().nullable().default(null),
  pair_code: z.string().nullable().default(null),
  pair_expires_ms: z.number().nullable().default(null),
  offset: z.number().int().default(0),
  last_error: z.string().nullable().default(null),
  last_error_at: z.string().nullable().default(null),
  /** Отправленные вопросы: id сообщения в чате → задача (последние QUESTIONS_MAX). */
  questions: z.array(MsgRefSchema).default([]),
  /** Сообщения «готово к приёмке» с кнопками «Влить»/«На паузу»: id сообщения → задача (последние QUESTIONS_MAX). */
  ready: z.array(MsgRefSchema).default([]),
});
type State = z.infer<typeof StateSchema>;

export interface TelegramDeps {
  db: DatabaseSync;
  board: Board;
  /** Файл токена бота (`<SHEBERHANA_HOME>/telegram-token`). */
  tokenFile: string;
  /** Адрес сайта для ссылок в сообщениях (например, `http://127.0.0.1:4310`). */
  siteUrl?: string;
  /** Подмена `fetch` (тесты). */
  fetch?: typeof fetch;
  /** Исполнители проекта для `/status`. */
  listRunners?: (projectId: number) => Runner[];
  now?: () => Date;
  /** Таймаут длинного опроса getUpdates, секунды. */
  pollTimeoutSec?: number;
  /** Пауза после ошибки опроса (удваивается до минуты). */
  retryMs?: number;
  /** Журнал сервиса; токен в сообщения не попадает. */
  log?: (msg: string) => void;
  /** Настройки и подмены локальной расшифровки голосовых (тесты). */
  voice?: VoiceOptions;
  /** Влить одну задачу через очередь слияния (`mergeQueue.mergeOne`); нет — кнопок «Влить» в сообщениях нет. */
  merge?: (projectId: number, id: string) => Promise<MergeResult>;
  /** Jev: понять, какой вариант выбран в ответе текстом или голосом; нет — ответ всегда идёт заметкой. */
  jev?: JevClient | undefined;
  /** Обработчик обновлений из чатов, кроме чата владельца (чат проекта, rooms/telegram-router.ts). */
  rooms?: TelegramRoomHook;
}

export interface TelegramChannel {
  sink: NotificationChannelSink;
  status(): TelegramStatus;
  setToken(token: string): Promise<TelegramStatus>;
  pair(): TelegramPair;
  sendTest(): Promise<void>;
  remove(): Promise<TelegramStatus>;
  /** Запустить опрос, если есть токен и чат (или действующий код привязки). */
  start(): void;
  stop(): Promise<void>;
  polling(): boolean;
  /** Один запрос getUpdates и разбор ответа (тесты). */
  pollOnce(signal?: AbortSignal): Promise<void>;
  handleUpdate(update: TgUpdate): Promise<void>;
  /** Подключить (или снять — null) обработчик чатов проекта; заменяет `deps.rooms`. */
  setRoomHook(hook: TelegramRoomHook | null): void;
  /** Вызов Bot API для чата проекта; нет токена — ошибка; токена в тексте ошибок нет. */
  callApi<T>(method: string, body: Record<string, unknown>): Promise<T>;
  /** Скачать файл по file_path из getFile, не больше maxBytes (файлы группы, rooms/telegram-media.ts). */
  downloadFile?(filePath: string, maxBytes: number): Promise<Buffer>;
  identity(): TelegramIdentity;
}

export function createTelegramChannel(deps: TelegramDeps): TelegramChannel {
  const { db, board, tokenFile } = deps;
  const fetchFn = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const pollTimeoutSec = deps.pollTimeoutSec ?? 25;
  const retryMs = deps.retryMs ?? 5000;
  const siteUrl = deps.siteUrl?.replace(/\/+$/, "");
  let roomHook: TelegramRoomHook | null = deps.rooms ?? null;

  // ---- состояние ----

  function load(): State {
    const raw = getSetting(db, SETTINGS_KEY);
    if (raw === undefined) return StateSchema.parse({});
    try {
      const parsed = StateSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : StateSchema.parse({});
    } catch {
      return StateSchema.parse({});
    }
  }

  function update(fn: (s: State) => void): State {
    const s = load();
    fn(s);
    setSetting(db, SETTINGS_KEY, JSON.stringify(s));
    return s;
  }

  function readToken(): string | null {
    try {
      const t = fs.readFileSync(tokenFile, "utf8").trim();
      return t === "" ? null : t;
    } catch {
      return null;
    }
  }

  function pairingActive(s: State): boolean {
    return s.pair_code !== null && s.pair_expires_ms !== null && s.pair_expires_ms > now().getTime();
  }

  function setError(err: unknown, token: string | null, where: string): string {
    const text = `${where}: ${errText(err, token)}`;
    update((s) => {
      s.last_error = text;
      s.last_error_at = nowSecond(now());
    });
    deps.log?.(`telegram: ${text}`);
    return text;
  }

  function clearError(): void {
    if (load().last_error === null) return;
    update((st) => {
      st.last_error = null;
      st.last_error_at = null;
    });
  }

  /** Вызов Bot API, чья ошибка только записывается в состояние (ответы в чат, нажатия, подписи). */
  async function quiet(token: string, where: string, p: Promise<unknown>): Promise<void> {
    try {
      await p;
    } catch (err) {
      setError(err, token, where);
    }
  }

  const reply = (token: string, chatId: number, text: string, replyTo?: number) =>
    quiet(token, "ответ в чат", api.sendMessage(fetchFn, token, chatId, text, replyTo));

  const answers = createTelegramAnswers({
    db, board, fetchFn, now, voice: deps.voice, merge: deps.merge, jev: deps.jev,
    readToken, load, setError, quiet, reply,
  });

  // ---- отправка уведомлений ----

  const sink: NotificationChannelSink = {
    name: "telegram",
    async send(n: Notification, channels: NotificationChannels): Promise<void> {
      // channels уже учитывает правило вида и тихие часы
      if (!channels.telegram) return;
      const token = readToken();
      const chatId = load().chat_id;
      if (!token || chatId === null) return;
      try {
        const keyboard = keyboardFor(db, n, deps.merge !== undefined);
        const withOptions = n.kind === "hold_question" && keyboard.length > 0;
        const text = formatNotification(db, n, withOptions, siteUrl);
        const msg = await api.sendMessage(fetchFn, token, chatId, text, undefined, keyboard);
        const taskId = n.task_id;
        const isReady = n.kind === "ready_to_accept" && keyboard.length > 0;
        if (taskId && (n.kind === "hold_question" || isReady)) {
          const entry = { message_id: msg.message_id, project_id: n.project_id, task_id: taskId };
          const key = isReady ? "ready" : "questions";
          update((s) => {
            s[key] = [...s[key].filter((q) => q.message_id !== msg.message_id), entry].slice(-QUESTIONS_MAX);
          });
        }
        clearError();
      } catch (err) {
        setError(err, token, "отправка");
      }
    },
  };

  // ---- приём ----

  /** Обновление из чата, кроме чата владельца, и не `/start` привязки — для чата проекта. */
  function isRoomUpdate(u: TgUpdate): boolean {
    const chat = u.callback_query ? u.callback_query.message?.chat : (u.message ?? u.edited_message)?.chat;
    if (!chat || chat.id === load().chat_id) return false;
    return !(u.message && /^\/start(?:@\w+)?(?:\s|$)/.test((u.message.text ?? "").trim()));
  }

  async function handleUpdate(u: TgUpdate): Promise<void> {
    if (roomHook && isRoomUpdate(u)) return roomHook.onRoomUpdate(u);
    if (u.callback_query) return answers.handleCallback(u.callback_query);
    const msg = u.message;
    if (!msg?.chat) return;
    const token = readToken();
    if (!token) return;
    const chatId = msg.chat.id;
    const text = (msg.text ?? "").trim();
    const st = load();

    const start = /^\/start(?:@\w+)?(?:\s+(\S+))?/.exec(text);
    if (start) {
      const code = start[1];
      if (code && pairingActive(st) && code === st.pair_code) {
        update((s) => {
          s.chat_id = chatId;
          s.owner_user_id = msg.from?.id ?? null;
          s.pair_code = null;
          s.pair_expires_ms = null;
        });
        return reply(token, chatId, "Чат привязан к sheberhana: сюда будут приходить уведомления. /status — кто работает и что ждёт.");
      }
      if (chatId !== st.chat_id) return;
      return reply(token, chatId, "Код не подошёл или устарел. Получите новый на сайте: Уведомления → Telegram.");
    }

    // чужие чаты молча игнорируются
    if (st.chat_id === null || chatId !== st.chat_id) return;

    if (/^\/status(?:@\w+)?\b/.test(text)) return reply(token, chatId, statusText(db, deps.listRunners));

    if (msg.reply_to_message) {
      const q = st.questions.find((x) => x.message_id === msg.reply_to_message!.message_id);
      if (q) return answers.answerQuestion(token, chatId, msg, q);
      return reply(token, chatId, "Это сообщение не вопрос задачи. Ответьте на сообщение с вопросом агента.", msg.message_id);
    }

    await reply(token, chatId, "Чтобы ответить агенту, ответьте (reply) на сообщение с вопросом. /status — кто работает и что ждёт.");
  }

  async function pollOnce(signal?: AbortSignal): Promise<void> {
    const token = readToken();
    if (!token) return;
    const updates = await api.call<TgUpdate[]>(
      fetchFn,
      token,
      "getUpdates",
      { offset: load().offset, timeout: pollTimeoutSec, allowed_updates: ["message", "edited_message", "callback_query"] },
      signal,
    );
    for (const u of updates) {
      // смещение — до разбора: битое обновление не должно приходить снова и снова
      update((s) => {
        s.offset = Math.max(s.offset, u.update_id + 1);
      });
      try {
        await handleUpdate(u);
      } catch (err) {
        setError(err, token, "разбор сообщения");
      }
    }
  }

  // ---- цикл опроса ----

  let running = false;
  let abort: AbortController | null = null;
  let wake: (() => void) | null = null;
  let loop: Promise<void> | null = null;

  function shouldPoll(): boolean {
    if (!readToken()) return false;
    const s = load();
    return s.chat_id !== null || pairingActive(s) || (roomHook?.wantsPolling?.() ?? false);
  }

  function wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      wake = () => {
        clearTimeout(timer);
        done();
      };
    });
  }

  async function run(): Promise<void> {
    let delay = retryMs;
    while (running && shouldPoll()) {
      abort = new AbortController();
      try {
        await pollOnce(abort.signal);
        delay = retryMs;
      } catch (err) {
        if (!running) break;
        setError(err, readToken(), "опрос");
        await wait(delay);
        delay = Math.min(delay * 2, RETRY_MAX_MS);
      } finally {
        abort = null;
      }
    }
    running = false;
  }

  function start(): void {
    if (running || !shouldPoll()) return;
    running = true;
    loop = run();
  }

  async function stop(): Promise<void> {
    running = false;
    abort?.abort();
    wake?.();
    await loop;
    loop = null;
  }

  function status(): TelegramStatus {
    const s = load();
    return TelegramStatusSchema.parse({
      configured: readToken() !== null,
      bot: s.bot,
      paired: s.chat_id !== null,
      pairing: pairingActive(s),
      last_error: s.last_error,
      last_error_at: s.last_error_at,
    });
  }

  async function setToken(raw: string): Promise<TelegramStatus> {
    const token = raw.trim();
    let me: { id: number; username?: string };
    try {
      me = await api.call<{ id: number; username?: string }>(fetchFn, token, "getMe", {});
    } catch (err) {
      throw new BoardError("bad_request", `Telegram не принял токен — ${errText(err, token)}`);
    }
    await stop();
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    fs.chmodSync(tokenFile, 0o600);
    update((s) => {
      // другой бот — старый чат, смещение и вопросы ему не принадлежат
      if (s.bot_id !== me.id) Object.assign(s, StateSchema.parse({}));
      s.bot_id = me.id;
      s.bot = me.username ?? null;
      s.last_error = null;
      s.last_error_at = null;
    });
    start();
    return status();
  }

  function pair(): TelegramPair {
    if (!readToken()) throw new BoardError("conflict", "Сначала сохраните токен бота");
    const code = crypto.randomBytes(4).toString("hex");
    const expires = now().getTime() + PAIR_TTL_MS;
    const s = update((st) => {
      st.pair_code = code;
      st.pair_expires_ms = expires;
    });
    start();
    return {
      code,
      bot: s.bot,
      link: s.bot ? `https://t.me/${s.bot}?start=${code}` : null,
      expires: nowSecond(new Date(expires)),
    };
  }

  async function sendTest(): Promise<void> {
    const token = readToken();
    if (!token) throw new BoardError("conflict", "Сначала сохраните токен бота");
    const chatId = load().chat_id;
    if (chatId === null) throw new BoardError("conflict", "Чат не привязан: получите код привязки и отправьте его боту");
    try {
      await api.sendMessage(fetchFn, token, chatId, "Проверка связи: sheberhana на связи, сюда будут приходить уведомления.");
    } catch (err) {
      const text = setError(err, token, "пробное сообщение");
      throw new BoardError("conflict", `Не удалось отправить — ${text}`);
    }
    clearError();
  }

  async function remove(): Promise<TelegramStatus> {
    await stop();
    fs.rmSync(tokenFile, { force: true });
    setSetting(db, SETTINGS_KEY, JSON.stringify(StateSchema.parse({})));
    return status();
  }

  return {
    sink, status, setToken, pair, sendTest, remove, start, stop, pollOnce, handleUpdate,
    polling: () => running,
    setRoomHook: (hook) => { roomHook = hook; },
    callApi: <T>(method: string, body: Record<string, unknown>) => api.callScrubbed<T>(fetchFn, readToken(), method, body),
    downloadFile: (filePath: string, maxBytes: number) => api.downloadFile(fetchFn, readToken(), filePath, maxBytes),
    identity() {
      const { bot_id, bot, owner_user_id } = load();
      return { bot_id, bot, owner_user_id };
    },
  };
}
