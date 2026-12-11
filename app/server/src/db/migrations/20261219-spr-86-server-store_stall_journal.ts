// журнал случаев остановки службы: снимок состояния в момент остановки
export const sql = `CREATE TABLE IF NOT EXISTS service_stalls (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  ms INTEGER NOT NULL,
  snapshot TEXT NOT NULL,
  cause TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_service_stalls_at ON service_stalls(at);`;
