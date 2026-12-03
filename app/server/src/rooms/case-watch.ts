import type { DatabaseSync } from "node:sqlite";
import type { ServerEvent, Topic } from "@sheberhana/shared";
import { messageView, topicView } from "../api/rooms.ts";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { getRoom, listMessages } from "../db/rooms.ts";
import { checkStuckCases, onCaseReply, onTaskMerged } from "./case.ts";

// Сервис сам ведёт обращения по событиям: задача влита → перепроверка, автор ответил → снова разбор,
// задача обращения долго в hold → сообщение в тему. Как уведомления о слиянии — подписка на шину.

type Row = Record<string, unknown>;

/** Последний id сообщения чата: всё, что новее, — написано текущим действием. */
export function lastMessageId(db: DatabaseSync): number {
  return Number((db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM room_messages").get() as Row).n);
}

/** Живые события после действия с обращением: темы (room.topic) и сообщения новее since (room.message). */
export function emitCaseChanges(db: DatabaseSync, bus: EventBus, topics: Topic[], since: number): void {
  const seen = new Set<number>();
  for (const t of topics) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    const room = getRoom(db, t.room_id);
    if (!room) continue;
    bus.emit({ type: "room.topic", project_id: room.project_id, room_id: room.id, topic: topicView(t) });
    for (const m of listMessages(db, room.id, { topic_id: t.id, limit: 50 })) {
      if (m.id <= since) continue;
      bus.emit({ type: "room.message", project_id: room.project_id, room_id: room.id, topic_num: t.num, message: messageView(m) });
    }
  }
}

export interface CaseWatchOptions {
  db: DatabaseSync;
  bus: EventBus;
  /** Время YYYY-MM-DD HH:MM:SS; по умолчанию — сейчас. */
  now?: () => string;
  /** Как часто искать задачи, застрявшие в hold; 0 — не по таймеру (только tick()). */
  intervalMs?: number;
}

export interface CaseWatch {
  /** Проверка застрявших в hold задач обращений. */
  tick(): void;
  dispose(): void;
}

export function watchCases(opts: CaseWatchOptions): CaseWatch {
  const { db, bus } = opts;
  const now = opts.now ?? (() => nowSecond());

  function guarded(what: string, fn: () => Topic[]): void {
    try {
      const since = lastMessageId(db);
      const topics = fn();
      if (topics.length > 0) emitCaseChanges(db, bus, topics, since);
    } catch (e) {
      console.error(`обращения: ${what}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  function handle(ev: ServerEvent): void {
    // задача для человека слияния не ждёт: её «Готово» (done от user:<id>) — то же, что слияние (SPR-46)
    if (ev.type === "task.event" && (ev.event.kind === "merged" || (ev.event.kind === "done" && ev.event.who.startsWith("user:")))) {
      guarded(`слияние ${ev.task_id}`, () => {
        const t = onTaskMerged(db, ev.project_id, ev.task_id, now());
        return t ? [t] : [];
      });
    } else if (ev.type === "room.message" && ev.message.author !== "system") {
      const m = ev.message;
      guarded(`ответ в теме ${ev.topic_num ?? "-"}`, () => {
        const t = onCaseReply(db, m, now());
        return t ? [t] : [];
      });
    }
  }

  const off = bus.on(handle);
  const tick = () => guarded("задачи в hold", () => checkStuckCases(db, now()));
  const ms = opts.intervalMs ?? 60_000;
  const timer = ms > 0 ? setInterval(tick, ms) : undefined;
  timer?.unref();

  return {
    tick,
    dispose() {
      off();
      if (timer) clearInterval(timer);
    },
  };
}
