// Вид уведомления room_digest — сводка чата команды (rooms/digest.ts), раньше шла как ready_to_accept.
// CHECK на notifications.kind (миграция 35) в SQLite не меняется на месте: таблица пересобирается
// с тем же набором колонок и индексов, записи переносятся как есть (id сохраняются).
// На notifications никто не ссылается внешним ключом, поэтому DROP старой таблицы безопасен.
export const sql = `CREATE TABLE notifications_new (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('hold_question','failed','ready_to_accept','merged','quota_warn','runners_idle','orchestra_waiting','room_digest')),
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  url TEXT NOT NULL,
  time TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  read INTEGER NOT NULL DEFAULT 0 CHECK (read IN (0, 1)),
  channels TEXT NOT NULL DEFAULT '[]'
);
INSERT INTO notifications_new (id, kind, project_id, task_id, title, text, url, time, read, channels)
  SELECT id, kind, project_id, task_id, title, text, url, time, read, channels FROM notifications;
DROP TABLE notifications;
ALTER TABLE notifications_new RENAME TO notifications;
CREATE INDEX notifications_read_id ON notifications (read, id DESC);
CREATE INDEX notifications_project_id ON notifications (project_id, id DESC);
CREATE INDEX notifications_task ON notifications (project_id, task_id, id DESC);`;
