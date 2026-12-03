// Паспорт проекта: давность (projects.passport_updated) и черновик от модели (один на проект).
// passport_updated ставит триггер: правка любого поля паспорта через любой путь (API проекта, db/projects.ts)
// отмечается без правок кода проекта. Формат времени как у nowMinute (местное, «ГГГГ-ММ-ДД ЧЧ:ММ»).
export const sql = `
ALTER TABLE projects ADD COLUMN passport_updated TEXT;
CREATE TRIGGER projects_passport_updated AFTER UPDATE OF description, stack, goal, rules, links ON projects
WHEN OLD.description IS NOT NEW.description OR OLD.stack IS NOT NEW.stack OR OLD.goal IS NOT NEW.goal
  OR OLD.rules IS NOT NEW.rules OR OLD.links IS NOT NEW.links
BEGIN
  UPDATE projects SET passport_updated = strftime('%Y-%m-%d %H:%M', 'now', 'localtime') WHERE id = NEW.id;
END;
CREATE TABLE project_passport_drafts (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  created TEXT NOT NULL,
  engine TEXT NOT NULL,
  model TEXT,
  run_id INTEGER,
  body TEXT NOT NULL
);
`;
