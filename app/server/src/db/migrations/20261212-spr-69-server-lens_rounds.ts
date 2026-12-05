// Круги линз задачи (журнал помех № 8): какой коммит смотрели, какие линзы дали ответ и что нашли. Следующий круг
// смотрит только изменения с прошлого и знает прежние замечания — не ходит по кругу по уже просмотренному коду.
export const sql = `CREATE TABLE lens_rounds (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  head TEXT NOT NULL,
  lenses TEXT NOT NULL DEFAULT '[]',
  findings TEXT NOT NULL DEFAULT '[]',
  created TEXT NOT NULL -- YYYY-MM-DD HH:MM:SS
);
CREATE INDEX lens_rounds_task ON lens_rounds (project_id, task_id, id);`;
