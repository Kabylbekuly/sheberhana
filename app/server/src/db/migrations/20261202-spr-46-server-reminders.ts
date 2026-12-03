// Напоминания людям по срокам тем и задач (docs/TEAM-CHAT.md, этап 4 «Команда»; SPR-46-SERVER-REMINDERS).
// room_reminder_settings — сроки и рабочие часы комнаты; строки нет — значения по умолчанию (rooms/reminders-time.ts):
// сигнал без разбора 4 рабочих часа, ждёт автора 2 рабочих дня, перепроверка 1, задача человека 3, вывод обсуждения 1;
// рабочие часы пн–пт 9–19 (work_days — цифры дней недели ISO, 1 = понедельник).
// room_reminders — отметка отправки: одно напоминание ступени stage (1 — тому, от кого ждут; 2 — ему и лиду;
// 3 — владельцу) на ожидание wait_key, начавшееся в since. Запись делается до отправки, поэтому после перезапуска
// сервиса то же напоминание не уходит повторно. read — человек видел его на сайте.
// Время — YYYY-MM-DD HH:MM:SS, местное, как nowSecond().
export const sql = `CREATE TABLE room_reminder_settings (
  room_id INTEGER PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  signal_hours REAL NOT NULL DEFAULT 4 CHECK (signal_hours > 0),
  author_days REAL NOT NULL DEFAULT 2 CHECK (author_days > 0),
  retest_days REAL NOT NULL DEFAULT 1 CHECK (retest_days > 0),
  task_days REAL NOT NULL DEFAULT 3 CHECK (task_days > 0),
  conclusion_days REAL NOT NULL DEFAULT 1 CHECK (conclusion_days > 0),
  work_start INTEGER NOT NULL DEFAULT 9 CHECK (work_start BETWEEN 0 AND 23),
  work_end INTEGER NOT NULL DEFAULT 19 CHECK (work_end BETWEEN 1 AND 24),
  work_days TEXT NOT NULL DEFAULT '12345',
  updated TEXT NOT NULL,
  CHECK (work_end > work_start)
);
CREATE TABLE room_reminders (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  wait_key TEXT NOT NULL,
  since TEXT NOT NULL,
  stage INTEGER NOT NULL CHECK (stage IN (1, 2, 3)),
  user_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  link TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('dm', 'group', 'site')),
  sent TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0 CHECK (read IN (0, 1)),
  UNIQUE (wait_key, since, stage, user_id)
);
CREATE INDEX room_reminders_user ON room_reminders (user_id, id DESC);`;
