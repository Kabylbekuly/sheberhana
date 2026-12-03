import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { MyWaitingSchema, OWNER_USER_ID, ReadRemindersResultSchema, ReadRemindersSchema } from "@sheberhana/shared";
import type { Project } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { ensureProjectRoom } from "../db/rooms.ts";
import { listAttention } from "../overview/attention.ts";
import { listRoomAttention, withRoomAttention } from "../rooms/attention.ts";
import { listMyWaiting, markRemindersRead } from "../rooms/my-waiting.ts";
import { createReminders } from "../rooms/reminders.ts";
import { ReminderSettingsSchema, getReminderSettings, setReminderSettings } from "../rooms/reminders-time.ts";
import { createDmSender } from "../rooms/telegram-dm.ts";
import { createScheduler } from "../runner/scheduler.ts";
import type { Scheduler } from "../runner/scheduler.ts";
import { parseBody } from "./errors.ts";
import { splitActor } from "./rooms-assign.ts";
import { actorOf } from "./users.ts";
import os from "node:os";

// Личное «Ждёт меня» и напоминания по срокам (docs/TEAM-CHAT.md, этап 4 «Команда»; SPR-46-SERVER-REMINDERS):
//  - GET  /api/me/waiting — для вошедшего человека его пункты в его проектах; владельцу — его пункты,
//    «ждёт меня» главной (attention) и всё чужое просроченное; плюс напоминания ему (уведомления на сайте);
//  - POST /api/me/reminders/read — отметить напоминания прочитанными ({up_to?: id});
//  - GET/PUT /api/projects/:pid/room/reminders — сроки и рабочие часы комнаты (менять — лид комнаты или владелец).
// Здесь же запускается проверка сроков: тот же планировщик, что у автоматизаций (runner/scheduler.ts, раз в минуту),
// а напоминания проверяются раз в REMINDERS_EVERY_MS; первая проверка — через этот срок после старта.

export const REMINDERS_EVERY_MS = 10 * 60_000;

function projectOf(db: DatabaseSync, raw: string): Project {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  const p = Number.isSafeInteger(id) ? getProject(db, id) : undefined;
  if (!p) throw new BoardError("not_found", `Проект ${raw} не найден`);
  return p;
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerMyWaiting(app, { db: ctx.db, runners: () => ctx.pool.listAll() });
  // проверка сроков — в рабочем сервисе (канал Telegram собран); в тестах на базе в памяти таймера нет
  if (ctx.telegram) {
    const dm = createDmSender({ db: ctx.db, api: ctx.telegram, scrub: () => ({ secrets: [ctx.token], home: os.homedir() }), log: (m) => app.log.warn(m) });
    const reminders = createReminders({ db: ctx.db, bus: ctx.bus, dm, log: (m) => app.log.warn(m) });
    const scheduler = startRemindersSchedule((now) => reminders.tick(now));
    app.addHook("onClose", async () => {
      scheduler.stop();
      dm.dispose();
    });
  }
}

/** Проверка сроков раз в everyMs на планировщике автоматизаций (тик раз в минуту, лишние тики пропускаются). */
export function startRemindersSchedule(tick: (now: string) => unknown, opts: { everyMs?: number; now?: () => Date } = {}): Scheduler {
  const every = opts.everyMs ?? REMINDERS_EVERY_MS;
  const clock = opts.now ?? (() => new Date());
  let last = clock().getTime();
  return createScheduler({
    now: clock,
    tick: (d) => {
      if (d.getTime() - last < every - 5_000) return;
      last = d.getTime();
      tick(nowSecond(d));
    },
    onError: (err) => console.error(`напоминания: ${err instanceof Error ? err.message : String(err)}`),
  });
}

export function registerMyWaiting(app: FastifyInstance, deps: { db: DatabaseSync; runners?: () => Parameters<typeof listAttention>[1]["runners"]; now?: () => string }): void {
  const { db } = deps;
  const now = deps.now ?? (() => nowSecond());

  /** Чей список: человек — свой, владелец и телефон — владельца; агент и MCP — нельзя. */
  const whoAsks = (req: Parameters<typeof actorOf>[0]): number => {
    const a = actorOf(req, db);
    if (a.kind === "user" && a.user_id !== undefined) return a.user_id;
    if (a.kind === "owner" || a.kind === "phone") return OWNER_USER_ID;
    throw new BoardError("forbidden", "«Ждёт меня» — только для людей");
  };

  app.get("/api/me/waiting", async (req) => {
    const uid = whoAsks(req);
    const at = now();
    // аргументы запросов MCP (check — команда оболочки) — только владельцу по токену или куке сайта, не телефону
    const mcpArgs = actorOf(req, db).kind === "owner";
    const attention =
      uid === OWNER_USER_ID ? withRoomAttention(listAttention(db, { runners: deps.runners?.() ?? [], mcpArgs }), listRoomAttention(db)).items : undefined;
    return MyWaitingSchema.parse(listMyWaiting(db, uid, { now: at, attention }));
  });

  app.post("/api/me/reminders/read", async (req) => {
    const uid = whoAsks(req);
    const body = parseBody(ReadRemindersSchema, req.body ?? {});
    return ReadRemindersResultSchema.parse({ marked: markRemindersRead(db, uid, body.up_to) });
  });

  type P = { Params: { pid: string } };
  app.get<P>("/api/projects/:pid/room/reminders", async (req) => {
    const p = projectOf(db, req.params.pid);
    const room = ensureProjectRoom(db, p.id, p.name, now());
    return { settings: getReminderSettings(db, room.id), can_edit: splitActor(req, db, p, room) !== null };
  });

  app.put<P>("/api/projects/:pid/room/reminders", async (req) => {
    const p = projectOf(db, req.params.pid);
    const room = ensureProjectRoom(db, p.id, p.name, now());
    if (splitActor(req, db, p, room) === null) throw new BoardError("forbidden", "сроки напоминаний меняет лид комнаты или владелец");
    const body = parseBody(ReminderSettingsSchema, { ...getReminderSettings(db, room.id), ...((req.body ?? {}) as object) });
    const settings = setReminderSettings(db, room.id, body, now());
    setAuditMeta(req, { action: "room.reminders", target: `project:${p.id}`, details: { ...settings } });
    return { settings, can_edit: true };
  });
}
