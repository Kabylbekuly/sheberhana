import type { AgentState, AgentStateSnapshot, AgentStateUpdate } from "@sheberhana/shared";
import { nextAgentState } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";

// Снимок состояния агента (working/permission/question/finished) по сигналу хука движка.
// Живёт в памяти службы, без SQLite. Один набор на шину событий: пул и запуски одной службы видят одно и то же.
// Снимок привязан к запуску и попытке (канал): поздний сигнал прежней попытки или запуска игнорируется.

export interface AgentStateChannel {
  /** Принять сигнал движка; false — канал уже не текущий, сигнал проигнорирован. */
  update(u: AgentStateUpdate): boolean;
  /** Закрыть канал и убрать его снимок (конец попытки/запуска); false — канал уже не текущий. */
  close(): boolean;
}

/** Приёмник смены состояния (только при смене, не на повтор); его сбой запуск не роняет. */
export type TransitionSink = (runId: number, state: AgentState, at: string) => void;

export interface AgentStates {
  /** Новая попытка запуска исполнителя: прежний канал и снимок исполнителя снимаются. */
  open(projectId: number, name: string, runId: number, onTransition?: TransitionSink): AgentStateChannel;
  get(projectId: number, name: string): AgentStateSnapshot | undefined;
  /** Убрать снимок и отключить текущий канал (новая задача, остановка, ошибка); true — что-то было. */
  clear(projectId: number, name: string): boolean;
}

interface Slot {
  token: object;
  runId: number;
  snapshot?: AgentStateSnapshot;
}

export function createAgentStates(): AgentStates {
  const slots = new Map<string, Slot>();
  const key = (projectId: number, name: string) => `${projectId}\0${name}`;
  return {
    open(projectId, name, runId, onTransition) {
      const k = key(projectId, name);
      const slot: Slot = { token: {}, runId };
      slots.set(k, slot);
      const current = () => slots.get(k)?.token === slot.token;
      return {
        update(u) {
          if (!current()) return false;
          const state = nextAgentState(slot.snapshot?.state ?? null, { kind: "update", update: u });
          if (state === null) return false;
          const changed = slot.snapshot?.state !== state;
          const at = nowSecond();
          slot.snapshot = { state, source: u.source, run_id: runId, updated_at: at };
          if (changed) {
            try {
              onTransition?.(runId, state, at);
            } catch {
              /* запись истории — не повод терять сигнал */
            }
          }
          return true;
        },
        close() {
          if (!current()) return false;
          slots.delete(k);
          return true;
        },
      };
    },
    get: (projectId, name) => slots.get(key(projectId, name))?.snapshot,
    clear: (projectId, name) => {
      const had = slots.get(key(projectId, name))?.snapshot !== undefined;
      slots.delete(key(projectId, name));
      return had;
    },
  };
}

const perBus = new WeakMap<EventBus, AgentStates>();

/** Набор снимков этой службы (по шине событий). */
export function agentStates(bus: EventBus): AgentStates {
  let s = perBus.get(bus);
  if (!s) {
    s = createAgentStates();
    perBus.set(bus, s);
  }
  return s;
}
