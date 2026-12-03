import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { createTelegramChannel } from "../src/notify/telegram.ts";
import type { TgUpdate } from "../src/notify/telegram.ts";
import { createRoomTelegramRouter } from "../src/rooms/telegram-router.ts";

// Общая обвязка тестов чата проекта ↔ Telegram: поддельный Bot API (настоящий Telegram не вызывается),
// канал уведомлений с подключённым роутером чатов проекта, два проекта.

export const BOT_TOKEN = "123456789:AAFakeTokenForTestsOnly_abcdefghijk";
export const BOT_ID = 777;
export const OWNER_CHAT = 4242;
export const OWNER_USER = 4242;
export const GROUP = -100500;
export const GROUP2 = -100600;

export interface Call {
  method: string;
  body: Record<string, unknown>;
}

/** Поддельный Bot API: запоминает вызовы; права бота и данные групп — по chat_id. */
export function fakeBotApi() {
  const calls: Call[] = [];
  const memberStatus = new Map<number, string>();
  const chats = new Map<number, { title: string; is_forum?: boolean }>();
  let chatMemberError: string | null = null;
  let nextMessageId = 100;
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = url.split("/").pop()!;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ method, body });
    const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    const fail = (description: string) => new Response(JSON.stringify({ ok: false, description }), { status: 400 });
    switch (method) {
      case "getMe":
        return ok({ id: BOT_ID, is_bot: true, username: "sheberhana_test_bot" });
      case "sendMessage":
        return ok({ message_id: nextMessageId++, chat: { id: body.chat_id }, text: body.text });
      case "getChatMember":
        if (chatMemberError) return fail(chatMemberError);
        return ok({ status: memberStatus.get(Number(body.chat_id)) ?? "member", user: { id: body.user_id } });
      case "getChat": {
        const c = chats.get(Number(body.chat_id));
        return c ? ok({ id: body.chat_id, type: "supergroup", ...c }) : fail("chat not found");
      }
      case "getUpdates":
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      default:
        return ok(true);
    }
  }) as typeof fetch;
  return {
    fetchFn,
    calls,
    memberStatus,
    chats,
    sent: () => calls.filter((c) => c.method === "sendMessage"),
    failChatMember: (d: string | null) => {
      chatMemberError = d;
    },
  };
}

export function setupRooms(opts: { now?: () => Date } = {}) {
  const db = openDb(":memory:");
  const board = createBoard({ db, bus: new EventBus() });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-tg-room-"));
  const tokenFile = path.join(dir, "telegram-token");
  const tg = fakeBotApi();
  const logs: string[] = [];
  const mk = (name: string) => insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}` }), "2026-12-01 10:00").id;
  const pid = mk("Кэлисти");
  const otherPid = mk("Другой");
  const now = opts.now ?? (() => new Date("2026-12-01T12:00:00"));
  const channel = createTelegramChannel({ db, board, tokenFile, fetch: tg.fetchFn, retryMs: 5, now, log: (m) => logs.push(m) });
  const router = createRoomTelegramRouter({
    db,
    api: channel,
    now,
    log: (m) => logs.push(m),
  });
  channel.setRoomHook(router);
  const cleanup = async () => {
    await channel.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  let updateId = 1;
  let messageId = 1;
  /** Сообщение в чат от человека. */
  const say = (chat: { id: number; type?: string; title?: string; is_forum?: boolean }, from: number, text: string, extra: Record<string, unknown> = {}) =>
    channel.handleUpdate({
      update_id: updateId++,
      message: { message_id: messageId++, chat, from: { id: from, first_name: "Айгерим", username: `u${from}` }, text, ...extra },
    } as TgUpdate);
  /** Настроить токен и привязать чат владельца (/start с кодом). */
  const pairOwner = async () => {
    await channel.setToken(BOT_TOKEN);
    const { code } = channel.pair();
    await say({ id: OWNER_CHAT, type: "private" }, OWNER_USER, `/start ${code}`);
    await channel.stop();
    tg.calls.length = 0;
  };
  return { db, board, channel, router, tg, logs, pid, otherPid, say, pairOwner, cleanup, tokenFile };
}

export const group = (id = GROUP, title = "Тестировщики") => ({ id, type: "supergroup", title });
