// Дорожная карта проекта (core/roadmap.ts): версия (parent_id NULL) → веха внутри версии → задачи.
// done_when — JSON-список {text, done}; changelog — список изменений, собранный при релизе (тег v<key>).
// roadmap_tasks: задача лежит не больше чем в одной версии или вехе (PRIMARY KEY (project_id, task_id)).
// Таблица tasks не меняется: удаление задачи или элемента карты снимает только связь.
export const sql = `CREATE TABLE roadmap_items (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES roadmap_items(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('version','milestone')),
  key TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  due TEXT, -- YYYY-MM-DD
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','active','released')),
  done_when TEXT NOT NULL DEFAULT '[]',
  position INTEGER NOT NULL DEFAULT 0,
  tag TEXT,
  released_at TEXT, -- YYYY-MM-DD HH:MM:SS
  changelog TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL,
  updated TEXT NOT NULL
);
CREATE INDEX roadmap_items_project ON roadmap_items (project_id, parent_id, position);
CREATE UNIQUE INDEX roadmap_items_version_key ON roadmap_items (project_id, key) WHERE kind = 'version';
CREATE TABLE roadmap_tasks (
  project_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL REFERENCES roadmap_items(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  PRIMARY KEY (project_id, task_id),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE
);
CREATE INDEX roadmap_tasks_item ON roadmap_tasks (item_id);`;
