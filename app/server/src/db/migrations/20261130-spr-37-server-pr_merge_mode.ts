export const sql = `
ALTER TABLE projects ADD COLUMN merge_mode TEXT NOT NULL DEFAULT 'local' CHECK (merge_mode IN ('local', 'pr'));
ALTER TABLE tasks ADD COLUMN pr_number INTEGER;
ALTER TABLE tasks ADD COLUMN pr_url TEXT;
ALTER TABLE tasks ADD COLUMN pr_ready INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN pr_return_owner TEXT;
CREATE TABLE task_pr_state (
  project_id INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  pushed_sha TEXT NOT NULL DEFAULT '',
  seen TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (project_id, task_id),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE
);
`;
