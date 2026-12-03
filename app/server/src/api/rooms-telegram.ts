import type { FastifyInstance } from "fastify";
import os from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { CreateRoomInviteSchema, RoomInviteSchema, RoomTelegramLinkCodeSchema, RoomTelegramStatusSchema } from "@sheberhana/shared";
import type { Room } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { ensureProjectRoom } from "../db/rooms.ts";
import { unlinkRoomTelegram } from "../db/rooms-telegram.ts";
import { DbError } from "../db/tx.ts";
import type { TelegramChannel } from "../notify/telegram.ts";
import { issueInvite, issueLinkCode, roomTelegramStatus } from "../rooms/telegram-link.ts";
import { createTelegramBridge } from "../rooms/telegram-bridge.ts";
import { createTelegramMedia } from "../rooms/telegram-media.ts";
import { createTelegramButtons } from "../rooms/telegram-buttons.ts";
import { createRoomTelegramRouter } from "../rooms/telegram-router.ts";
import { parseBody } from "./errors.ts";

// Чат проекта ↔ группа Telegram (SPR-45): код связи группы, состояние, отвязка, приглашения людей.
// Здесь же к каналу Telegram подключается роутер чатов проекта (rooms/telegram-router.ts): app.ts не меняется.
// Токен бота в ответы не попадает: состояние берёт только имя бота, ошибки Telegram идут через scrubToken.

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  if (ctx.telegram) {
    const log = app.log;
    // мост группы ↔ чат проекта: сообщения в обе стороны, темы форума; из исходящего вырезаются токен сервиса и ~/.sheberhana
    // файлы группы (скриншоты, логи, голосовые) — в папку файлов сервиса; нет папки — только текст
    const media = ctx.filesDir ? createTelegramMedia({ api: ctx.telegram, filesDir: ctx.filesDir, log: (m) => log.warn(m) }) : undefined;
    const bridge = createTelegramBridge({ db: ctx.db, bus: ctx.bus, api: ctx.telegram, log: (m) => log.warn(m), scrub: () => ({ secrets: [ctx.token], home: os.homedir() }), ...(media ? { media } : {}) });
    app.addHook("onClose", async () => bridge.dispose());
    // кнопки под сообщениями группы: карточки по событиям, нажатия и ответы на просьбы бота (✗, 👎, «Доработать»)
    const { planner, orchestraRunner } = ctx;
    const buttons = createTelegramButtons({
      db: ctx.db,
      bus: ctx.bus,
      board: ctx.board,
      api: ctx.telegram,
      outbox: bridge.outbox,
      log: (m) => log.warn(m),
      scrub: () => ({ secrets: [ctx.token], home: os.homedir() }),
      ...(planner ? { startQuickTask: (pid: number, data: { text: string }) => planner.startQuickTask(pid, data) } : {}),
      ...(orchestraRunner ? { startOrchestra: (id: number) => orchestraRunner.start(id) } : {}),
    });
    app.addHook("onClose", async () => buttons.dispose());
    ctx.telegram.setRoomHook(
      createRoomTelegramRouter({
        db: ctx.db,
        api: ctx.telegram,
        log: (m) => log.warn(m),
        onMessage: async (room, from, msg) => {
          if (!(await buttons.onReply(room, from, msg))) await bridge.onMessage(room, from, msg);
        },
        onEdited: bridge.onEdited,
        onCallback: buttons.onCallback,
      }),
    );
    // связанные группы слушаются и без чата владельца (app.ts запускает опрос только при привязке уведомлений)
    ctx.telegram.start();
  }
  registerRoomsTelegram(app, { db: ctx.db, ...(ctx.telegram ? { telegram: ctx.telegram } : {}) });
}

export function registerRoomsTelegram(
  app: FastifyInstance,
  deps: { db: DatabaseSync; telegram?: TelegramChannel; now?: () => Date },
): void {
  const { db, telegram } = deps;
  const now = deps.now ?? (() => new Date());

  function roomOf(raw: string): Room {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const project = Number.isSafeInteger(id) ? getProject(db, id) : undefined;
    if (!project) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return ensureProjectRoom(db, project.id, project.name, nowSecond(now()));
  }

  /** Канал с токеном бота; иначе 409 с объяснением. */
  function needBot(): TelegramChannel {
    if (!telegram) throw new BoardError("conflict", "Канал Telegram не настроен в этом запуске сервиса");
    if (!telegram.status().configured) throw new BoardError("conflict", "Сначала сохраните токен бота: Уведомления → Telegram");
    return telegram;
  }

  app.get<{ Params: { pid: string } }>("/api/projects/:pid/room/telegram", async (req) => {
    const room = roomOf(req.params.pid);
    const configured = telegram?.status().configured ?? false;
    return RoomTelegramStatusSchema.parse(await roomTelegramStatus(db, room, telegram, configured, now()));
  });

  app.post<{ Params: { pid: string } }>("/api/projects/:pid/room/telegram/link", async (req, reply) => {
    const room = roomOf(req.params.pid);
    const tg = needBot();
    const out = issueLinkCode(db, room, now(), tg.identity().bot);
    // код должен дойти до сервиса: опрос нужен и без чата владельца
    tg.start();
    reply.code(201);
    return RoomTelegramLinkCodeSchema.parse(out);
  });

  app.delete<{ Params: { pid: string } }>("/api/projects/:pid/room/telegram", async (req) => {
    const room = roomOf(req.params.pid);
    unlinkRoomTelegram(db, room.id);
    const configured = telegram?.status().configured ?? false;
    return RoomTelegramStatusSchema.parse(await roomTelegramStatus(db, room, telegram, configured, now()));
  });

  app.post<{ Params: { pid: string } }>("/api/projects/:pid/room/members/invite", async (req, reply) => {
    const room = roomOf(req.params.pid);
    const body = parseBody(CreateRoomInviteSchema, req.body);
    const tg = needBot();
    let out;
    try {
      out = issueInvite(db, room, body, now(), tg.identity().bot);
    } catch (err) {
      if (err instanceof DbError) throw new BoardError("bad_request", err.message);
      throw err;
    }
    tg.start();
    reply.code(201);
    return RoomInviteSchema.parse(out);
  });
}
