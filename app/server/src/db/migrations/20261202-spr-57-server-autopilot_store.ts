// Автопилот (SPR-57): настройка проекта и журнал решений.
// project_autopilot — одна строка на проект; нет строки — автопилот выключен (новые проекты получают «выкл» без правок).
// Сид: у проекта sheberhana автопилот включён.
// autopilot_actions — журнал решений автопилота; UNIQUE (project_id, item_key) держит идемпотентность:
// один пункт «Ждёт меня» обрабатывается один раз. undo — JSON для отмены, NULL — отмена невозможна.
export const sql = `CREATE TABLE project_autopilot (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  plan_max INTEGER NOT NULL DEFAULT 8,
  hourly_max INTEGER NOT NULL DEFAULT 20,
  disabled_reason TEXT NOT NULL DEFAULT '',
  updated TEXT NOT NULL -- YYYY-MM-DD HH:MM:SS
);
INSERT INTO project_autopilot (project_id, enabled, plan_max, hourly_max, disabled_reason, updated)
  SELECT id, 1, 8, 20, '', strftime('%Y-%m-%d %H:%M:%S', 'now', 'localtime') FROM projects WHERE name = 'sheberhana';
CREATE TABLE autopilot_actions (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_kind TEXT NOT NULL,
  action TEXT NOT NULL,
  task_id TEXT,
  plan_id INTEGER,
  question_id INTEGER,
  item_key TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  undo TEXT,
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'failed')),
  error TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  undone_at TEXT,
  undone_by TEXT,
  UNIQUE (project_id, item_key)
);
CREATE INDEX autopilot_actions_project ON autopilot_actions (project_id, created);`;
