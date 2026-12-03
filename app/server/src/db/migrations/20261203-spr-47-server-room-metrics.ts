// История статусов тем чата (SPR-47-SERVER-ROOM_METRICS, docs/TEAM-CHAT.md, этап 5 «Отчёты»).
// topic_status_log: переход темы from_status → to_status в момент at, кто перевёл (ключ участника; system — сервис).
// Пишется в той же транзакции, что и перевод (db/rooms.ts moveTopic; переходы сервиса — через addSystemMessage).
// Колонки названы from_status/to_status, а не from/to: это слова SQL.
// Задним числом — из системных сообщений «статус: from → to» или «статус: from → to (причина)», которые уже писал
// moveTopic (кто — в author_role) и сервис (author_role пуст → system). Порядок — по id сообщения.
export const sql = `CREATE TABLE topic_status_log (
  id INTEGER PRIMARY KEY,
  topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  at TEXT NOT NULL,
  who TEXT NOT NULL
);
CREATE INDEX topic_status_log_topic ON topic_status_log (topic_id, id);
CREATE INDEX topic_status_log_at ON topic_status_log (at);
INSERT INTO topic_status_log (topic_id, from_status, to_status, at, who)
WITH m AS (
  SELECT id, topic_id, created, COALESCE(NULLIF(trim(author_role), ''), 'system') AS who, substr(text, 9) AS rest
  FROM room_messages
  WHERE author = 'system' AND kind = 'system' AND topic_id IS NOT NULL AND substr(text, 1, 8) = 'статус: ' AND instr(text, ' → ') > 0
),
p AS (
  SELECT id, topic_id, created, who,
    substr(rest, 1, instr(rest, ' → ') - 1) AS from_status,
    substr(rest, instr(rest, ' → ') + 3) AS tail
  FROM m
),
q AS (
  SELECT id, topic_id, created, who, from_status,
    CASE WHEN instr(tail, ' ') > 0 THEN substr(tail, 1, instr(tail, ' ') - 1) ELSE tail END AS to_status
  FROM p
)
SELECT topic_id, from_status, to_status, created, who FROM q
WHERE from_status GLOB '[a-z]*' AND to_status GLOB '[a-z]*' AND from_status NOT GLOB '*[^a-z_]*' AND to_status NOT GLOB '*[^a-z_]*'
ORDER BY id;`;
