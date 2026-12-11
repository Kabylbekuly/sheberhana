// переходы состояния агента по запускам: каждая смена состояния с временем
export const sql = `CREATE TABLE IF NOT EXISTS agent_transitions (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('working','permission','question','finished')),
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_transitions_run ON agent_transitions(run_id, id);`;
