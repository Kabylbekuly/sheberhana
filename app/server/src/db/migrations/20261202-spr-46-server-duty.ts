// Дежурства и раскладка работы по эскалации (docs/TEAM-CHAT.md, этап 4 «Команда»; SPR-46-SERVER-LEAD_ASSIGN).
// room_duty — график дежурств на роль: участник комнаты (member_id) дежурит с from_time до to_time (NULL — без конца);
// weekly = 1 — смена в недельной очереди роли (по очереди по неделям, по порядку id). Ручная отметка
// room_members.on_duty остаётся постоянным дежурством.
// room_duty_calls — зов дежурного-человека в тему: ждём ответа до deadline (рабочие часы роли), иначе передаём
// следующему (state handed); ответил — answered; тема закрыта — cancelled.
// room_splits — предложение раскладки техлида (действие propose_split): пункты JSON, применяет лид или владелец.
// Время — YYYY-MM-DD HH:MM:SS, местное, как nowSecond().
export const sql = `CREATE TABLE room_duty (
  id INTEGER PRIMARY KEY,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('tester', 'analyst', 'lead', 'techlead', 'dev', 'moderator', 'owner')),
  member_id INTEGER NOT NULL REFERENCES room_members(id) ON DELETE CASCADE,
  from_time TEXT NOT NULL,
  to_time TEXT,
  weekly INTEGER NOT NULL DEFAULT 0 CHECK (weekly IN (0, 1)),
  created TEXT NOT NULL,
  CHECK (to_time IS NULL OR to_time > from_time)
);
CREATE INDEX room_duty_role ON room_duty (room_id, role);
CREATE TABLE room_duty_calls (
  id INTEGER PRIMARY KEY,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  topic_id INTEGER REFERENCES topics(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  member_id INTEGER REFERENCES room_members(id) ON DELETE SET NULL,
  since TEXT NOT NULL,
  deadline TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'answered', 'handed', 'cancelled')),
  closed TEXT
);
CREATE INDEX room_duty_calls_topic ON room_duty_calls (room_id, topic_id, role);
CREATE INDEX room_duty_calls_waiting ON room_duty_calls (deadline) WHERE state = 'waiting';
CREATE TABLE room_splits (
  id INTEGER PRIMARY KEY,
  topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  author TEXT NOT NULL,
  analysis TEXT NOT NULL DEFAULT '',
  items TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'applied', 'replaced')),
  created TEXT NOT NULL,
  applied TEXT,
  applied_by TEXT
);
CREATE INDEX room_splits_topic ON room_splits (topic_id, id);`;
