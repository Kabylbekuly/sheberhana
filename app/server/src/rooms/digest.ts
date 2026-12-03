import type { DatabaseSync } from "node:sqlite";
import type { Notification, NotificationChannels } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { getNotificationSettings, insertNotification } from "../db/notifications.ts";
import { getRoomTelegram } from "../db/rooms-telegram.ts";
import { isQuietHours } from "../notify/notifier.ts";
import { roomLink } from "./attention.ts";
import { DIGEST_KINDS, DIGEST_LATE_MS, cronOf, getDigestSettings, lastRecordedSlot, lastSlot, parsedCron, recordDigestRun } from "./digest-settings.ts";
import type { DigestKind } from "./digest-settings.ts";
import { groupDigestText, ownerDigestText } from "./digest-text.ts";
import type { DigestRoom, DigestTextOptions } from "./digest-text.ts";
import { toMs } from "./metrics-calc.ts";
import { renderChunks } from "./telegram-format.ts";
import type { ScrubOptions } from "./telegram-format.ts";
import type { TelegramOutbox } from "./telegram-outbox.ts";

// Сводки чата команды по расписанию (docs/TEAM-CHAT.md, этап 5 «Отчёты»; SPR-47-SERVER-ROOM_DIGEST).
// Раз в минуту (планировщик автоматизаций, api/rooms-digest.ts) для каждой комнаты неархивного проекта и каждого вида
// сводки ищется последняя минута расписания не позже сейчас и позже последней отмеченной. Нашлась:
//  - опоздали больше чем на час (сервис был выключен) — отметка skipped и строка в журнал, сводка за прошлое не уходит;
//  - иначе сначала отметка sent (уникально по комнате, виду и минуте), потом отправка: перезапуск сервиса в ту же
//    минуту не отправит сводку второй раз.
// Утро — владельцу уведомлением вида room_digest («Сводка чата»): в ленту «Уведомления» (сайт) и в его чат с ботом,
// если Telegram включён правилом этого вида (по умолчанию включён); в тихие часы уведомлений — только на сайт.
// Неделя — в группу Telegram комнаты, в General (без темы форума); группы нет — сводка не уходит (отметка с пометкой).

export interface DigestOwnerSink {
  /** Канал уведомлений владельца (notify/telegram.ts sink): шлёт запись в его чат с ботом. */
  send(n: Notification, channels: NotificationChannels): void | Promise<void>;
}

export interface DigestsOptions extends DigestTextOptions {
  db: DatabaseSync;
  bus?: EventBus | undefined;
  /** Чат владельца с ботом; нет — утренняя только на сайте. */
  owner?: DigestOwnerSink | undefined;
  /** Очередь отправки в группы (rooms/telegram-outbox.ts); нет — недельная не уходит. */
  outbox?: TelegramOutbox | undefined;
  scrub?: (() => ScrubOptions) | undefined;
  log?: ((msg: string) => void) | undefined;
}

export interface DigestResult {
  room_id: number;
  project_id: number;
  kind: DigestKind;
  slot: string;
  status: "sent" | "skipped";
  /** Куда ушло: site, telegram (владельцу), group; пропуск — пусто. */
  channels: string[];
  note: string;
}

export interface Digests {
  /** Проверить расписание на момент now и отправить то, что пора. */
  tick(now: Date): DigestResult[];
  /** Текст сводки сейчас, без отправки и без отметок. */
  preview(roomId: number, kind: DigestKind, now: Date): string;
}

type Row = Record<string, unknown>;

/** Комнаты неархивных проектов. */
export function digestRooms(db: DatabaseSync, roomId: number | null = null): DigestRoom[] {
  const rows = db
    .prepare(
      `SELECT r.id, r.project_id, p.name FROM rooms r JOIN projects p ON p.id = r.project_id AND p.archived = 0
       WHERE (?1 IS NULL OR r.id = ?1) ORDER BY r.id`,
    )
    .all(roomId) as Row[];
  return rows.map((r) => ({ id: Number(r.id), project_id: Number(r.project_id), project_name: String(r.name) }));
}

export function digestText(db: DatabaseSync, room: DigestRoom, kind: DigestKind, now: Date, o: DigestTextOptions = {}): string {
  return kind === "owner" ? ownerDigestText(db, room, now, o) : groupDigestText(db, room, now, o);
}

const TITLE: Record<DigestKind, string> = { owner: "Сводка чата: утро", group: "Сводка чата: неделя" };

export function createDigests(opts: DigestsOptions): Digests {
  const { db } = opts;
  const log = (m: string) => opts.log?.(`сводки чата: ${m}`);
  const textOpts: DigestTextOptions = { siteUrl: opts.siteUrl };

  /**
   * Утро владельцу: запись в «Уведомления» (вид room_digest), в его чат с ботом — если Telegram включён
   * правилом «Сводка чата» и сейчас не тихие часы.
   */
  function sendOwner(room: DigestRoom, text: string, now: Date): string[] {
    const settings = getNotificationSettings(db);
    const quiet = isQuietHours(settings.quiet_hours, now);
    const telegram = settings.rules.room_digest.telegram && !quiet && opts.owner !== undefined;
    const channels = telegram ? (["app", "telegram"] as const) : (["app"] as const);
    const record = insertNotification(db, {
      kind: "room_digest",
      project_id: room.project_id,
      title: `${TITLE.owner} · ${room.project_name}`,
      text,
      url: roomLink(room.project_id, null),
      time: nowSecond(now),
      channels: [...channels],
    });
    opts.bus?.emit({ type: "notification", project_id: room.project_id, notification: record });
    if (telegram) {
      try {
        const r = opts.owner!.send(record, { app: true, browser: false, telegram: true });
        if (r && typeof (r as Promise<void>).then === "function") {
          void (r as Promise<void>).catch((e: unknown) => log(`утро ${room.project_name}: ${e instanceof Error ? e.message : String(e)}`));
        }
      } catch (e) {
        log(`утро ${room.project_name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return ["site", ...(telegram ? ["telegram"] : [])];
  }

  /** Неделя в группу: General (без темы), куски ≤ 4096. */
  function sendGroup(room: DigestRoom, text: string): { channels: string[]; note: string } {
    const chatId = getRoomTelegram(db, room.id)?.chat_id ?? null;
    if (chatId === null) return { channels: [], note: "группа Telegram не связана" };
    if (!opts.outbox) return { channels: [], note: "Telegram не настроен" };
    for (const html of renderChunks("", text, opts.scrub?.() ?? {})) {
      opts.outbox.enqueue({
        chat_id: chatId,
        method: "sendMessage",
        body: () => ({ chat_id: chatId, text: html, parse_mode: "HTML", link_preview_options: { is_disabled: true } }),
        what: `сводка недели ${room.project_name}`,
        onFailed: (e) => log(`неделя ${room.project_name}: ${e instanceof Error ? e.message : String(e)}`),
      });
    }
    return { channels: ["group"], note: "" };
  }

  function runOne(room: DigestRoom, kind: DigestKind, now: Date): DigestResult | null {
    const cron = parsedCron(cronOf(getDigestSettings(db, room.id), kind));
    if (!cron) return null;
    const slot = lastSlot(cron, now, lastRecordedSlot(db, room.id, kind));
    if (slot === null) return null;
    const at = nowSecond(now);
    const base = { room_id: room.id, project_id: room.project_id, kind, slot };
    const late = now.getTime() - toMs(slot);
    if (late > DIGEST_LATE_MS) {
      const note = `опоздание ${Math.round(late / 60_000)} мин — пропущена`;
      if (recordDigestRun(db, { room_id: room.id, kind, slot, status: "skipped", at, note })) {
        log(`${kind === "owner" ? "утро" : "неделя"} ${room.project_name} за ${slot.slice(0, 16)}: ${note}`);
        return { ...base, status: "skipped", channels: [], note };
      }
      return null;
    }
    // отметка до отправки: перезапуск в ту же минуту второй раз не отправит
    if (!recordDigestRun(db, { room_id: room.id, kind, slot, status: "sent", at, note: "" })) return null;
    const text = digestText(db, room, kind, now, textOpts);
    if (kind === "owner") return { ...base, status: "sent", channels: sendOwner(room, text, now), note: "" };
    const g = sendGroup(room, text);
    if (g.note) {
      db.prepare("UPDATE room_digest_runs SET note = ? WHERE room_id = ? AND kind = ? AND slot = ?").run(g.note, room.id, kind, slot);
      log(`неделя ${room.project_name}: ${g.note}`);
    }
    return { ...base, status: "sent", channels: g.channels, note: g.note };
  }

  return {
    tick(now) {
      const out: DigestResult[] = [];
      for (const room of digestRooms(db)) {
        for (const kind of DIGEST_KINDS) {
          try {
            const r = runOne(room, kind, now);
            if (r) out.push(r);
          } catch (e) {
            log(`${kind} ${room.project_name}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      }
      return out;
    },
    preview(roomId, kind, now) {
      const room = digestRooms(db, roomId)[0];
      if (!room) throw new Error(`комната ${roomId} не найдена`);
      return digestText(db, room, kind, now, textOpts);
    },
  };
}
