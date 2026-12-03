import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, ensureProjectRoom } from "../src/db/rooms.ts";
import { acceptRoomInvite, createRoomInvite, findRoomInvite, linkRoomTelegram } from "../src/db/rooms-telegram.ts";
import { createTelegramChannel } from "../src/notify/telegram.ts";
import type { TgUpdate } from "../src/notify/telegram.ts";
import { createTelegramBridge } from "../src/rooms/telegram-bridge.ts";
import { createTelegramOutbox } from "../src/rooms/telegram-outbox.ts";
import { createRoomTelegramRouter } from "../src/rooms/telegram-router.ts";

// Обвязка тестов моста группы ↔ чат проекта: поддельный Bot API (настоящий Telegram не вызывается),
// поддельные часы очереди (паузы не ждут, а двигают время), проект с комнатой, связанной группой,
// тестировщиком из Telegram и агентом-аналитиком.

export const BOT_TOKEN = "123456789:AAFakeTokenForTestsOnly_abcdefghijk";
export const GROUP = -1001234567;
export const TESTER = 501;
export const STRANGER = 909;

export interface Call {
  method: string;
  body: Record<string, unknown>;
}

export function fakeBotApi() {
  const calls: Call[] = [];
  /** Сколько раз подряд ответить 429 на метод и с каким retry_after. */
  const limits = new Map<string, { times: number; after: number }>();
  let nextMessage = 1000;
  let nextThread = 50;
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = String(input).split("/").pop()!;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ method, body });
    const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    const lim = limits.get(method);
    if (lim && lim.times > 0) {
      lim.times--;
      return new Response(
        JSON.stringify({ ok: false, error_code: 429, description: `Too Many Requests: retry after ${lim.after}`, parameters: { retry_after: lim.after } }),
        { status: 429 },
      );
    }
    switch (method) {
      case "getMe":
        return ok({ id: 777, is_bot: true, username: "sheberhana_test_bot" });
      case "sendMessage":
        return ok({ message_id: nextMessage++, chat: { id: body.chat_id }, text: body.text });
      case "createForumTopic":
        return ok({ message_thread_id: nextThread++, name: body.name, icon_color: 0 });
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
    of: (method: string) => calls.filter((c) => c.method === method),
    rateLimit: (method: string, times: number, after: number) => limits.set(method, { times, after }),
  };
}

export async function setupBridge(opts: { forum?: boolean } = {}) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-tg-bridge-"));
  const tg = fakeBotApi();
  const logs: string[] = [];
  const channel = createTelegramChannel({ db, board, tokenFile: path.join(dir, "telegram-token"), fetch: tg.fetchFn, retryMs: 5, log: (m) => logs.push(m) });
  await channel.setToken(BOT_TOKEN);
  await channel.stop();

  const pid = insertProject(db, CreateProjectSchema.parse({ name: "Кэлисти", path: "/tmp/kelisti" }), "2026-12-01 10:00").id;
  const room = ensureProjectRoom(db, pid, "Кэлисти", "2026-12-01 10:00:00");
  linkRoomTelegram(db, { room_id: room.id, chat_id: GROUP, title: "Тестировщики", is_forum: opts.forum ?? true, time: "2026-12-01 10:00:00" });
  createRoomInvite(db, { room_id: room.id, code: "inv1", name: "Айгерим", role: "tester", expires: "2026-12-02 10:00:00", time: "2026-12-01 10:00:00" });
  acceptRoomInvite(db, findRoomInvite(db, "inv1", "2026-12-01 10:00:00")!, { user_id: TESTER, username: "aigerim", display_name: "Айгерим" }, "2026-12-01 10:00:00");
  const agent = insertAgent(db, { name: "analyst-a", role: "lead", engine: "fake", model: "claude-sonnet-4-5", allowed_commands: [] });
  addMember(db, { room_id: room.id, kind: "agent", agent_id: agent.id, role: "analyst", on_duty: true });

  // часы очереди: пауза не ждёт, а двигает время
  let clock = Date.parse("2026-12-01T12:00:00Z");
  const sleeps: number[] = [];
  const outbox = createTelegramOutbox({
    api: channel,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    log: (m) => logs.push(m),
  });
  const bridge = createTelegramBridge({
    db,
    bus,
    api: channel,
    outbox,
    now: () => new Date("2026-12-01T12:00:00"),
    log: (m) => logs.push(m),
    scrub: () => ({ secrets: ["service-token-abcdef"], home: "/Users/owner" }),
  });
  channel.setRoomHook(createRoomTelegramRouter({ db, api: channel, log: (m) => logs.push(m), onMessage: bridge.onMessage, onEdited: bridge.onEdited }));

  let updateId = 1;
  let messageId = 1;
  const chat = { id: GROUP, type: "supergroup", title: "Тестировщики", ...(opts.forum ?? true ? { is_forum: true } : {}) };
  /** Сообщение в группу; возвращает само обновление (для повторной доставки). */
  const say = async (from: number, text: string, extra: Record<string, unknown> = {}): Promise<TgUpdate> => {
    const u = {
      update_id: updateId++,
      message: { message_id: messageId++, chat, from: { id: from, first_name: "Айгерим" }, text, ...extra },
    } as TgUpdate;
    await channel.handleUpdate(u);
    return u;
  };
  const cleanup = async () => {
    bridge.dispose();
    await channel.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { db, bus, channel, bridge, outbox, tg, logs, sleeps, pid, room, agent, chat, say, flush: () => outbox.idle(), cleanup, now: () => clock };
}
