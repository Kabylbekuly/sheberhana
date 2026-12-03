// Личные ключи MCP с уровнем прав и режимом, и запросы внешних ИИ на подтверждение владельцем (SPR-37-SERVER-MCP_PERMISSIONS).
// Ключ хранится только хешем (sha256 hex); сам ключ показывается один раз при создании.
export const sql = `
CREATE TABLE mcp_keys (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  level TEXT NOT NULL CHECK (level IN ('read', 'write', 'manage')),
  mode TEXT NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto', 'ask')),
  created TEXT NOT NULL,
  last_used TEXT
);
CREATE TABLE mcp_requests (
  id INTEGER PRIMARY KEY,
  key_id INTEGER REFERENCES mcp_keys(id) ON DELETE SET NULL,
  key_name TEXT NOT NULL,
  tool TEXT NOT NULL,
  args TEXT NOT NULL DEFAULT '{}',
  project_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'failed')),
  result TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL,
  decided TEXT
);
CREATE INDEX mcp_requests_status ON mcp_requests(status, id);
`;
