// Автопилот пауз (SPR-72): «решать вопросы» включается у всех проектов, в том числе выключивших его раньше;
// owner_todos — список «Дела владельца» (не задачи доски): автопилот оставляет владельцу дело, владелец закрывает
// его отметкой done_at/done_by, отмена решения удаляет пункт. task_id — без внешнего ключа на tasks (составной ключ).
export const sql = `UPDATE project_autopilot SET judge_questions = 1;
CREATE TABLE owner_todos (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT,
  text TEXT NOT NULL,
  created TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  done_at TEXT,
  done_by TEXT
);
CREATE INDEX owner_todos_project ON owner_todos (project_id, id);`;
