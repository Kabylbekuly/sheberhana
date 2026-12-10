import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";

/**
 * Состояние агента внутри запуска. Не статус задачи: задача остаётся в своём статусе, а это точный сигнал движка.
 * Нет точного сигнала — нет и снимка (null/отсутствующее поле), состояние не выдумывают.
 */
export const AgentStateSchema = z.enum(["working", "permission", "question", "finished"]);
export type AgentState = z.infer<typeof AgentStateSchema>;

/** Откуда пришёл сигнал. Сейчас только хук движка. */
export const AgentStateSourceSchema = z.enum(["hook"]);
export type AgentStateSource = z.infer<typeof AgentStateSourceSchema>;

/** Что движок сообщает через EngineJob.onAgentState: время и run_id назначает служба. */
export const AgentStateUpdateSchema = z.object({
  state: AgentStateSchema,
  source: AgentStateSourceSchema,
});
export type AgentStateUpdate = z.infer<typeof AgentStateUpdateSchema>;

/** Снимок в Runner.agent_state. */
export const AgentStateSnapshotSchema = z.object({
  state: AgentStateSchema,
  source: AgentStateSourceSchema,
  run_id: z.number().int().positive(),
  updated_at: DateTimeSecSchema,
});
export type AgentStateSnapshot = z.infer<typeof AgentStateSnapshotSchema>;

/** Сигналы, которые двигают состояние. */
export type AgentSignal =
  | { kind: "update"; update: AgentStateUpdate }
  /** Подтверждённый новый ход (например, ответ владельца принят движком). */
  | { kind: "turn_started" }
  /** Обычный вывод агента (stdout, текст, шаги): ожидание не снимает. */
  | { kind: "output" };

/**
 * Переход состояния. finished — конец хода и держится до подтверждённого нового хода;
 * permission/question снимает только явный сигнал или новый ход, не обычный вывод.
 */
export function nextAgentState(current: AgentState | null, signal: AgentSignal): AgentState | null {
  switch (signal.kind) {
    case "update":
      return signal.update.state;
    case "turn_started":
      return "working";
    case "output":
      return current;
  }
}
