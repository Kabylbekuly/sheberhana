import type { DatabaseSync } from "node:sqlite";
import { topicCode } from "@sheberhana/shared";
import type { RoomMessage, ServerEvent, TopicStatus } from "@sheberhana/shared";
import { messageView } from "../api/rooms.ts";
import type { EventBus } from "../core/bus.ts";
import { getRoom, getTopic } from "../db/rooms.ts";
import { callsForMessage, callsForTopic } from "./dispatch.ts";
import type { DispatchCall } from "./dispatch.ts";
import { answerDuty, callDuty, checkDutyTimeouts, dutyNow } from "./duty.ts";
import type { AgentHandoff, DutyOutcome } from "./duty.ts";

// Наблюдатель дежурств: на те же поводы, что у диспетчера агентов (rooms/dispatch.ts), зовёт дежурного-человека
// по графику (rooms/duty.ts), отмечает его ответ и по таймеру передаёт молчащего следующему. Эскалация зовёт
// ещё и лида — он распределяет работу (rooms/assign.ts). Ходы агентов при передаче — через agent().

export interface DutyWatchOptions {
  db: DatabaseSync;
  bus: EventBus;
  /** Ход агента роли, до которого дошла передача; нет — агента не зовём (сообщение «передано» всё равно пишется). */
  agent?: ((call: AgentHandoff) => Promise<unknown>) | undefined;
  now?: (() => string) | undefined;
  /** Как часто проверять сроки; 0 — только tick(). */
  intervalMs?: number | undefined;
}

export interface DutyWatch {
  tick(): void;
  dispose(): void;
}

function emit(db: DatabaseSync, bus: EventBus, messages: RoomMessage[]): void {
  for (const m of messages) {
    const room = getRoom(db, m.room_id);
    if (!room) continue;
    const num = m.topic_id === null ? null : (getTopic(db, m.topic_id)?.num ?? null);
    bus.emit({ type: "room.message", project_id: room.project_id, room_id: room.id, topic_num: num, message: messageView(m) });
  }
}

export function startDutyWatch(opts: DutyWatchOptions): DutyWatch {
  const { db, bus } = opts;
  const now = opts.now ?? dutyNow;
  const seen = new Map<number, TopicStatus>();

  const apply = (what: string, fn: () => DutyOutcome) => {
    try {
      const out = fn();
      emit(db, bus, out.messages);
      for (const a of out.agents) void opts.agent?.(a)?.catch(() => undefined);
    } catch (e) {
      console.error(`дежурства: ${what}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const callAll = (calls: DispatchCall[]) => {
    for (const c of calls) apply(`зов @${c.role}`, () => callDuty(db, c, now()));
  };

  const handle = (e: ServerEvent) => {
    if (e.type === "room.message") {
      const m = e.message;
      if (m.author === "system" || m.kind === "system") return;
      apply("ответ", () => {
        answerDuty(db, m, now());
        return { messages: [], agents: [] };
      });
      callAll(callsForMessage(db, m));
    } else if (e.type === "room.topic") {
      const t = getTopic(db, e.topic.id);
      if (!t) return;
      const prev = seen.get(t.id);
      seen.set(t.id, t.status);
      const calls = callsForTopic(db, t, prev);
      // эскалация: кроме техлида (разбор и раскладка) — лид, он распределяет работу
      if (t.kind === "case" && t.status === "escalated" && prev !== "escalated") {
        calls.push({ room_id: t.room_id, topic_id: t.id, role: "lead", reason: `обращение ${topicCode(t)} эскалировано — нужно распределить работу` });
      }
      callAll(calls);
    }
  };

  const off = bus.on(handle);
  const tick = () => apply("сроки", () => checkDutyTimeouts(db, now()));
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
