import type { DatabaseSync } from "node:sqlite";
import type { AgentState } from "@sheberhana/shared";

export interface AgentTransition {
  id: number;
  run_id: number;
  state: AgentState;
  at: string;
}

/** Записать смену состояния агента в запуске. */
export function recordTransition(db: DatabaseSync, runId: number, state: AgentState, at: string): void {
  db.prepare("INSERT INTO agent_transitions (run_id, state, at) VALUES (?, ?, ?)").run(runId, state, at);
}

/** Переходы запуска по порядку записи. */
export function listTransitions(db: DatabaseSync, runId: number): AgentTransition[] {
  return db
    .prepare("SELECT id, run_id, state, at FROM agent_transitions WHERE run_id = ? ORDER BY id")
    .all(runId) as unknown as AgentTransition[];
}
