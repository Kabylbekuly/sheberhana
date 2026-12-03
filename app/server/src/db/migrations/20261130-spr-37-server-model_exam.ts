// экзамен моделей на своих задачах: экзамен (модель, размер, потолок) и его задачи с итогом сравнения
export const sql = `CREATE TABLE exams (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  engine TEXT NOT NULL,
  model TEXT NOT NULL,
  size INTEGER NOT NULL,
  complexity TEXT CHECK (complexity IN ('easy','normal','hard')),
  budget_usd REAL NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','finished','stopped','failed')),
  reason TEXT NOT NULL DEFAULT '',
  started TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  finished TEXT
);
CREATE INDEX exams_project ON exams (project_id, id DESC);
CREATE TABLE exam_items (
  id INTEGER PRIMARY KEY,
  exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  complexity TEXT NOT NULL CHECK (complexity IN ('easy','normal','hard')),
  merged TEXT NOT NULL,
  position INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','error','skipped')),
  outcome TEXT CHECK (outcome IN ('done','hold','none')),
  outcome_text TEXT NOT NULL DEFAULT '',
  check_ok INTEGER,
  check_output TEXT NOT NULL DEFAULT '',
  files_expected INTEGER NOT NULL DEFAULT 0,
  files_actual INTEGER NOT NULL DEFAULT 0,
  files_matched INTEGER NOT NULL DEFAULT 0,
  file_match REAL,
  size_ratio REAL,
  passed INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  seconds INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  started TEXT,
  finished TEXT
);
CREATE INDEX exam_items_exam ON exam_items (exam_id, position);`;
