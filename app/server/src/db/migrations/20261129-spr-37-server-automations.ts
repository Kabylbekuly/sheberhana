// Автоматизации «когда → то» (core/automations.ts): правило проекта — when/then в JSON, включено, последний запуск,
// счётчик, итог последнего срабатывания, причина выключения сервисом; checked — последняя проверенная минута cron.
// automation_fires — срабатывания для защиты от петель (раз в 5 минут на задачу, 20 за час); task_id '' — без задачи (cron).
export const sql = `CREATE TABLE automations (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  when_kind TEXT NOT NULL,
  when_json TEXT NOT NULL,
  then_kind TEXT NOT NULL,
  then_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run TEXT, -- YYYY-MM-DD HH:MM:SS
  runs INTEGER NOT NULL DEFAULT 0,
  last_result TEXT NOT NULL DEFAULT '',
  disabled_reason TEXT NOT NULL DEFAULT '',
  checked TEXT, -- YYYY-MM-DD HH:MM
  created TEXT NOT NULL,
  updated TEXT NOT NULL
);
CREATE INDEX automations_project ON automations (project_id, id);
CREATE TABLE automation_fires (
  automation_id INTEGER NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL -- YYYY-MM-DD HH:MM:SS
);
CREATE INDEX automation_fires_rule ON automation_fires (automation_id, at);`;
