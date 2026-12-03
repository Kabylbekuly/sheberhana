import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import os from "node:os";
import { DEFAULT_DIGEST_SETTINGS, DigestPreviewBodySchema, DigestPreviewSchema, DigestSettingsPatchSchema, RoomDigestViewSchema } from "@sheberhana/shared";
import type { RoomDigestView } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";
import { actorOf } from "./users.ts";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { ensureProjectRoom } from "../db/rooms.ts";
import { createDigests } from "../rooms/digest.ts";
import type { Digests } from "../rooms/digest.ts";
import { getDigestSettings, listDigestRuns, setDigestSettings } from "../rooms/digest-settings.ts";
import { createTelegramOutbox } from "../rooms/telegram-outbox.ts";
import { createScheduler } from "../runner/scheduler.ts";
import type { Scheduler } from "../runner/scheduler.ts";
import { publicSiteUrl } from "../overview/site-url.ts";

// Сводки чата команды (docs/TEAM-CHAT.md, этап 5 «Отчёты»; SPR-47-SERVER-ROOM_DIGEST), только владельцу:
//  - GET/PUT /api/projects/:pid/room/digest — расписание (owner_cron — утро владельцу, group_cron — неделя в группу;
//    пустая строка — выключено) и последние отметки отправки;
//  - POST /api/projects/:pid/room/digest/preview {kind} — текст сводки сейчас, без отправки.
// Здесь же расписание: планировщик автоматизаций (runner/scheduler.ts, раз в минуту) в рабочем сервисе
// (канал Telegram собран); в тестах на базе в памяти таймера нет.

type P = { Params: { pid: string } };

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const siteUrl = publicSiteUrl(process.env.SHEBERHANA_SITE_URL);
  const scrub = () => ({ secrets: [ctx.token], home: os.homedir() });
  if (ctx.telegram) {
    const tg = ctx.telegram;
    const outbox = createTelegramOutbox({ api: tg, log: (m) => app.log.warn(m) });
    const digests = createDigests({
      db: ctx.db,
      bus: ctx.bus,
      owner: tg.sink,
      outbox,
      siteUrl,
      scrub,
      log: (m) => app.log.warn(m),
    });
    registerRoomDigest(app, { db: ctx.db, digests });
    const scheduler = startDigestSchedule(digests);
    app.addHook("onClose", async () => {
      scheduler.stop();
      outbox.dispose();
    });
    return;
  }
  registerRoomDigest(app, { db: ctx.db, digests: createDigests({ db: ctx.db, bus: ctx.bus, siteUrl, scrub }) });
}

/** Проверка расписания сводок раз в минуту. */
export function startDigestSchedule(digests: Digests, opts: { now?: () => Date } = {}): Scheduler {
  return createScheduler({
    ...(opts.now ? { now: opts.now } : {}),
    tick: (d) => {
      digests.tick(d);
    },
    onError: (err) => console.error(`сводки чата: ${err instanceof Error ? err.message : String(err)}`),
  });
}

export function registerRoomDigest(app: FastifyInstance, deps: { db: DatabaseSync; digests: Digests; now?: () => Date }): void {
  const { db, digests } = deps;
  const now = deps.now ?? (() => new Date());

  /** Проект и комната; сводки — только владельцу (человеку со входом — 404, как будто маршрута нет для него). */
  function access(req: FastifyRequest, raw: string) {
    const pid = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const project = Number.isSafeInteger(pid) ? getProject(db, pid) : undefined;
    if (!project) throw new BoardError("not_found", `Проект ${raw} не найден`);
    const actor = actorOf(req, db);
    if (actor.kind === "user") throw new BoardError("forbidden", "сводки чата настраивает только владелец");
    return { project, room: ensureProjectRoom(db, project.id, project.name, nowSecond(now())) };
  }

  const view = (roomId: number): RoomDigestView =>
    RoomDigestViewSchema.parse({ settings: getDigestSettings(db, roomId), defaults: DEFAULT_DIGEST_SETTINGS, runs: listDigestRuns(db, roomId, 10) });

  app.get<P>("/api/projects/:pid/room/digest", async (req) => view(access(req, req.params.pid).room.id));

  app.put<P>("/api/projects/:pid/room/digest", async (req) => {
    const { project, room } = access(req, req.params.pid);
    const patch = parseBody(DigestSettingsPatchSchema, req.body ?? {});
    const settings = setDigestSettings(db, room.id, { ...getDigestSettings(db, room.id), ...patch }, nowSecond(now()));
    setAuditMeta(req, { action: "room.digest", target: `project:${project.id}`, details: { ...settings } });
    return view(room.id);
  });

  app.post<P>("/api/projects/:pid/room/digest/preview", async (req) => {
    const { room } = access(req, req.params.pid);
    const body = parseBody(DigestPreviewBodySchema, req.body ?? {});
    return DigestPreviewSchema.parse({ kind: body.kind, text: digests.preview(room.id, body.kind, now()) });
  });
}
