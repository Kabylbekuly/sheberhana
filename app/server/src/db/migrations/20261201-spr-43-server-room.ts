// Чат команды (docs/TEAM-CHAT.md, этапы 1 и 1б): комната проекта, участники, темы (обращения, обсуждения,
// вопросы, решения), связи тем, сообщения, предложения и голоса; tasks.topic_id — задачи темы.
// Статус темы проверяется общим списком всех видов; подходит ли он виду — в коде (rooms/status.ts).
// Время — YYYY-MM-DD HH:MM:SS. plan_id и orchestra_id без внешнего ключа: таблицы планов пересобирались миграциями.
export const sql = `CREATE TABLE rooms (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  spend_cap_day REAL NOT NULL DEFAULT 10.0 CHECK (spend_cap_day >= 0),
  spend_cap_topic REAL NOT NULL DEFAULT 1.0 CHECK (spend_cap_topic >= 0),
  created TEXT NOT NULL
);
CREATE TABLE room_members (
  id INTEGER PRIMARY KEY,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
  agent_id INTEGER REFERENCES agents(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL CHECK (role IN ('tester', 'analyst', 'lead', 'techlead', 'dev', 'moderator', 'owner')),
  on_duty INTEGER NOT NULL DEFAULT 0 CHECK (on_duty IN (0, 1)),
  CHECK ((kind = 'agent' AND agent_id IS NOT NULL) OR (kind = 'human' AND agent_id IS NULL AND name <> ''))
);
CREATE UNIQUE INDEX room_members_unique ON room_members (room_id, kind, COALESCE(agent_id, 0), name, role);
CREATE TABLE topics (
  id INTEGER PRIMARY KEY,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  num INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('case', 'discussion', 'question', 'decision')),
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('signal', 'triage', 'waiting', 'fixing', 'retest', 'escalated', 'closed',
    'open', 'ideas', 'converge', 'conclusion', 'answered', 'accepted', 'dropped')),
  author TEXT NOT NULL,
  owner TEXT,
  brief TEXT NOT NULL DEFAULT '',
  due TEXT,
  conclusion TEXT,
  decision_num INTEGER,
  plan_id INTEGER,
  orchestra_id INTEGER,
  severity TEXT,
  env TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  reopened_from INTEGER REFERENCES topics(id) ON DELETE SET NULL,
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  closed TEXT,
  UNIQUE (room_id, num)
);
CREATE INDEX topics_room_kind ON topics (room_id, kind, status, num);
CREATE TABLE topic_links (
  from_topic INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  to_topic INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('spawned', 'duplicate', 'reopen')),
  PRIMARY KEY (from_topic, to_topic, kind)
);
CREATE INDEX topic_links_to ON topic_links (to_topic);
CREATE TABLE room_messages (
  id INTEGER PRIMARY KEY,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  topic_id INTEGER REFERENCES topics(id) ON DELETE CASCADE,
  author TEXT NOT NULL,
  author_role TEXT,
  text TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'question', 'proposal', 'summary', 'action', 'system')),
  reply_to INTEGER REFERENCES room_messages(id) ON DELETE SET NULL,
  source TEXT NOT NULL DEFAULT 'site' CHECK (source IN ('site', 'telegram')),
  external_id TEXT,
  run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  attachments TEXT NOT NULL DEFAULT '[]',
  created TEXT NOT NULL
);
CREATE INDEX room_messages_topic ON room_messages (room_id, topic_id, id);
CREATE UNIQUE INDEX room_messages_external ON room_messages (room_id, source, external_id) WHERE external_id IS NOT NULL;
CREATE TABLE proposals (
  id INTEGER PRIMARY KEY,
  topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  num INTEGER NOT NULL,
  author TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  pros TEXT NOT NULL DEFAULT '',
  cons TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'merged', 'rejected', 'chosen')),
  merged_into INTEGER REFERENCES proposals(id) ON DELETE SET NULL,
  reason TEXT,
  created TEXT NOT NULL,
  UNIQUE (topic_id, num)
);
CREATE TABLE proposal_votes (
  proposal_id INTEGER NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  voter TEXT NOT NULL,
  value INTEGER NOT NULL CHECK (value IN (1, -1)),
  reason TEXT,
  voter_kind TEXT NOT NULL CHECK (voter_kind IN ('human', 'agent')),
  PRIMARY KEY (proposal_id, voter),
  CHECK (value = 1 OR trim(COALESCE(reason, '')) <> '')
);
ALTER TABLE tasks ADD COLUMN topic_id INTEGER REFERENCES topics(id) ON DELETE SET NULL;
CREATE INDEX tasks_topic ON tasks (topic_id);`;
