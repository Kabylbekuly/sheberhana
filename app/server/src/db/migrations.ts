import { STARTUP_ROLES } from "@sheberhana/shared";

export type Migration = { version: number; name: string; sql: string };

const sqlStr = (s: string): string => `'${s.replaceAll("'", "''")}'`;

// Набор по умолчанию. INSERT OR IGNORE по key: уже существующие роли (в том числе
// правленные владельцем) не затираются.
const ROLES_SEED_SQL = STARTUP_ROLES.map(
  (r, i) =>
    `INSERT OR IGNORE INTO roles (key, title, rights, summary, instruction, builtin, position) VALUES (${[
      sqlStr(r.key),
      sqlStr(r.title),
      sqlStr(r.rights),
      sqlStr(r.summary),
      sqlStr(r.instruction),
      "1",
      String(i + 1),
    ].join(", ")});`,
).join("\n");

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "init",
    sql: `CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`,
  },
  {
    version: 2,
    name: "core",
    sql: `CREATE TABLE projects (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  main_branch TEXT NOT NULL DEFAULT 'main',
  check_cmd TEXT NOT NULL DEFAULT '',
  setup TEXT NOT NULL DEFAULT '',
  conflict_zones TEXT NOT NULL DEFAULT '[]',
  review INTEGER NOT NULL DEFAULT 0,
  auto_merge INTEGER NOT NULL DEFAULT 0,
  created TEXT NOT NULL
);
CREATE TABLE tasks (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  sprint INTEGER NOT NULL,
  area TEXT NOT NULL,
  priority TEXT NOT NULL CHECK (priority IN ('P0','P1','P2','P3')),
  status TEXT NOT NULL CHECK (status IN ('draft','new','work','review','hold','done','old')),
  owner TEXT,
  reviewer TEXT,
  branch TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '[]',
  depends_on TEXT NOT NULL DEFAULT '[]',
  check_cmd TEXT NOT NULL DEFAULT '',
  engine TEXT,
  model TEXT,
  max_turns INTEGER,
  hold_reason TEXT,
  merged TEXT,
  returns INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  body TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  PRIMARY KEY (project_id, id)
);
CREATE INDEX tasks_status ON tasks (project_id, status);
CREATE TABLE task_events (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  time TEXT NOT NULL,
  who TEXT NOT NULL,
  text TEXT NOT NULL,
  FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE
);
CREATE INDEX task_events_task ON task_events (project_id, task_id, id);
CREATE TABLE agents (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('lead','worker','reviewer')),
  engine TEXT NOT NULL,
  model TEXT,
  instruction TEXT,
  allowed_commands TEXT NOT NULL DEFAULT '[]',
  budget_usd REAL,
  budget_tokens INTEGER
);
CREATE TABLE models (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  connection TEXT NOT NULL CHECK (connection IN ('cli','api_key')),
  price_input REAL NOT NULL DEFAULT 0,
  price_output REAL NOT NULL DEFAULT 0,
  price_cache_read REAL NOT NULL DEFAULT 0,
  price_cache_write REAL NOT NULL DEFAULT 0,
  UNIQUE (provider, model_id)
);
CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT,
  agent TEXT NOT NULL,
  role TEXT NOT NULL,
  engine TEXT NOT NULL,
  model TEXT,
  started TEXT NOT NULL,
  finished TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  exit_code INTEGER,
  seconds INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX runs_task ON runs (project_id, task_id);
CREATE INDEX runs_started ON runs (started);
CREATE TABLE usage (
  run_id INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  turns INTEGER NOT NULL DEFAULT 0,
  input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  model TEXT NOT NULL DEFAULT ''
);`,
  },
  {
    version: 3,
    name: "project_commands",
    sql: `ALTER TABLE projects ADD COLUMN commands TEXT NOT NULL DEFAULT '[]';`,
  },
  {
    version: 4,
    name: "agents_runs",
    sql: `ALTER TABLE runs ADD COLUMN agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL;
CREATE INDEX runs_agent ON runs (agent_id, started);
INSERT OR IGNORE INTO models (provider, model_id, connection) VALUES
  ('anthropic', 'claude-opus-5-5', 'cli'),
  ('anthropic', 'claude-sonnet-5-5', 'cli'),
  ('anthropic', 'claude-haiku-5-5', 'cli'),
  ('anthropic', 'claude-fable-5-2', 'cli');`,
  },
  {
    version: 5,
    name: "project_archive",
    sql: `ALTER TABLE projects ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    version: 6,
    name: "event_kinds",
    // Разметка старых строк — те же правила и порядок, что eventKind (core/event-kind.ts).
    sql: `ALTER TABLE task_events ADD COLUMN kind TEXT NOT NULL DEFAULT '';
UPDATE task_events SET kind = CASE
  WHEN who = 'kit-import' OR instr(text, 'импорт из kit') = 1 THEN 'import'
  WHEN instr(text, 'создана') = 1 THEN 'created'
  WHEN instr(text, 'черновик снят') = 1 THEN 'ready'
  WHEN instr(text, 'взял в работу') = 1 THEN 'take'
  WHEN instr(text, 'взял на проверку') = 1 THEN 'review_take'
  WHEN instr(text, 'возвращена в new') = 1 THEN 'release'
  WHEN instr(text, 'проверка освобождена') = 1 THEN 'review_release'
  WHEN instr(text, 'HOLD: ') = 1 AND (
    who = 'sheber'
    OR instr(text, 'не удалось создать worktree') > 0
    OR instr(text, 'завершился, не закрыв задачу') > 0
    OR instr(text, 'проверить нельзя') > 0
    OR instr(text, 'завершился, не вынеся решения') > 0
    OR instr(text, 'проверка вернула') > 0
  ) THEN 'hold_auto'
  WHEN instr(text, 'HOLD: ') = 1 AND who = 'lead' THEN 'hold_owner'
  WHEN instr(text, 'HOLD: ') = 1 THEN 'hold'
  WHEN instr(text, 'снята с hold') = 1 THEN 'resume'
  WHEN instr(text, 'закрытие отклонено') = 1 THEN 'check_failed'
  WHEN instr(text, 'готово, ждёт проверки') = 1 OR instr(text, 'переведена на проверку') = 1 THEN 'to_review'
  WHEN instr(text, 'готово') = 1 THEN 'done'
  WHEN instr(text, 'ОДОБРЕНО') = 1 THEN 'approve'
  WHEN instr(text, 'ВОЗВРАЩЕНА С ПРОВЕРКИ') = 1 THEN 'reject'
  WHEN instr(text, 'влита в ') = 1 THEN 'merged'
  WHEN instr(text, 'СЛИЯНИЕ НЕ ПРОШЛО') = 1 THEN 'bounced'
  WHEN instr(text, 'расход запуска: ') = 1 OR instr(text, 'расход проверки: ') = 1 THEN 'usage'
  ELSE 'note'
END;
CREATE INDEX task_events_time ON task_events (time, id);
CREATE INDEX runs_finished ON runs (finished);
CREATE TABLE runner_exits (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL,
  time TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  kind TEXT NOT NULL CHECK (kind IN ('finished','stopped','budget','error')),
  reason TEXT NOT NULL
);
CREATE INDEX runner_exits_name ON runner_exits (project_id, name, id);
CREATE INDEX runner_exits_time ON runner_exits (time);`,
  },
  {
    version: 7,
    name: "complexity_routing",
    // JSON правил — копия DEFAULT_ROUTING из @sheberhana/shared (routing.ts): миграция — застывший SQL и код не импортирует,
    // иначе смена DEFAULT_ROUTING задним числом меняла бы уже выпущенную миграцию. Совпадение проверяет db-complexity.test.ts.
    sql: `ALTER TABLE tasks ADD COLUMN complexity TEXT CHECK (complexity IN ('easy','normal','hard'));
ALTER TABLE tasks ADD COLUMN complexity_auto INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN complexity TEXT;
ALTER TABLE runs ADD COLUMN model_source TEXT;
ALTER TABLE runs ADD COLUMN model_reason TEXT;
ALTER TABLE task_events ADD COLUMN run_id INTEGER;
INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (
  'routing',
  '{"rules":{"easy":{"engine":"claude","model":"claude-haiku-5-5"},"normal":{"engine":"claude","model":"claude-sonnet-5-5"},"hard":{"engine":"claude","model":"claude-opus-5-5"}},"escalate_after":2}',
  strftime('%Y-%m-%d %H:%M:%S','now','localtime')
);`,
  },
  {
    version: 8,
    name: "plans",
    sql: `CREATE TABLE plans (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  goal TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','ready','approved','discarded','failed','stopped')),
  engine TEXT NOT NULL,
  model TEXT,
  max_turns INTEGER NOT NULL,
  run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  summary TEXT NOT NULL DEFAULT '',
  questions TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  file_errors TEXT NOT NULL DEFAULT '[]',
  created TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  updated TEXT NOT NULL
);
CREATE INDEX plans_project ON plans (project_id, id);
CREATE UNIQUE INDEX plans_one_running ON plans (project_id) WHERE status = 'running';
ALTER TABLE tasks ADD COLUMN plan_id INTEGER REFERENCES plans(id) ON DELETE SET NULL;
CREATE INDEX tasks_plan ON tasks (plan_id);`,
  },
  {
    version: 9,
    name: "knowledge_base",
    sql: `CREATE TABLE kb_pages (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES kb_pages(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('overview','requirements','decisions','questions','free')),
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL,
  updated_by_kind TEXT NOT NULL CHECK (updated_by_kind IN ('owner','agent')),
  deleted TEXT, -- YYYY-MM-DD HH:MM:SS: в корзине с этого времени
  created TEXT NOT NULL,
  updated TEXT NOT NULL
);
CREATE INDEX kb_pages_project ON kb_pages (project_id, parent_id, position);
CREATE TABLE kb_versions (
  id INTEGER PRIMARY KEY,
  page_id INTEGER NOT NULL REFERENCES kb_pages(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL,
  author TEXT NOT NULL,
  author_kind TEXT NOT NULL CHECK (author_kind IN ('owner','agent')),
  note TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL,
  UNIQUE (page_id, version)
);
CREATE TABLE kb_proposals (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  page_id INTEGER REFERENCES kb_pages(id) ON DELETE SET NULL,
  file TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL,
  parent_id INTEGER, body TEXT NOT NULL, base_version INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
  created TEXT NOT NULL, decided TEXT
);
CREATE INDEX kb_proposals_plan ON kb_proposals (plan_id, id);
CREATE TABLE kb_questions (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  page_id INTEGER REFERENCES kb_pages(id) ON DELETE SET NULL,
  plan_id INTEGER REFERENCES plans(id) ON DELETE SET NULL,
  text TEXT NOT NULL, asked_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered')),
  answer TEXT NOT NULL DEFAULT '', answered_by TEXT, answered TEXT,
  created TEXT NOT NULL
);
CREATE INDEX kb_questions_project ON kb_questions (project_id, status, id);
ALTER TABLE plans ADD COLUMN kind TEXT NOT NULL DEFAULT 'tasks' CHECK (kind IN ('tasks','kb_draft'));`,
  },
  {
    version: 10,
    name: "agent_level",
    sql: `ALTER TABLE agents ADD COLUMN level TEXT CHECK (level IN ('junior','middle','senior'));`,
  },
  {
    version: 11,
    name: "project_profile",
    sql: `ALTER TABLE projects ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN stack TEXT NOT NULL DEFAULT '[]';
ALTER TABLE projects ADD COLUMN goal TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN rules TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN links TEXT NOT NULL DEFAULT '[]';
ALTER TABLE projects ADD COLUMN max_runners INTEGER NOT NULL DEFAULT 2;
ALTER TABLE projects ADD COLUMN default_budget_usd REAL;`,
  },
  {
    version: 12,
    name: "model_engine_name_tier",
    sql: `ALTER TABLE models ADD COLUMN engine TEXT NOT NULL DEFAULT '';
ALTER TABLE models ADD COLUMN name TEXT NOT NULL DEFAULT '';
ALTER TABLE models ADD COLUMN tier TEXT CHECK (tier IN ('cheap','mid','strong'));
UPDATE models SET engine = CASE provider
  WHEN 'anthropic' THEN 'claude' WHEN 'google' THEN 'gemini' WHEN 'openai' THEN 'codex' ELSE provider END;
UPDATE models SET name = CASE
  WHEN model_id LIKE '%opus%' THEN 'Opus'
  WHEN model_id LIKE '%fable%' THEN 'Fable'
  WHEN model_id LIKE '%sonnet%' THEN 'Sonnet'
  WHEN model_id LIKE '%haiku%' THEN 'Haiku'
  WHEN model_id = 'gemini-2.5-pro' THEN 'Gemini 2.5 Pro'
  WHEN model_id = 'gemini-2.5-flash' THEN 'Gemini 2.5 Flash'
  ELSE model_id END;
UPDATE models SET tier = CASE
  WHEN model_id LIKE '%haiku%' OR model_id = 'gemini-2.5-flash' THEN 'cheap'
  WHEN model_id LIKE '%sonnet%' THEN 'mid'
  WHEN model_id LIKE '%opus%' OR model_id LIKE '%fable%' OR model_id = 'gemini-2.5-pro' THEN 'strong'
  ELSE NULL END;`,
  },
  {
    version: 13,
    name: "roles",
    sql: `CREATE TABLE roles (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  rights TEXT NOT NULL CHECK (rights IN ('lead','worker','reviewer')),
  summary TEXT NOT NULL DEFAULT '',
  instruction TEXT NOT NULL DEFAULT '',
  builtin INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0
);
${ROLES_SEED_SQL}`,
  },
  {
    version: 14,
    name: "agent_role_id",
    // нынешние агенты получают роль по имени; прочие остаются без роли, имена не меняются
    sql: `ALTER TABLE agents ADD COLUMN role_id INTEGER REFERENCES roles(id) ON DELETE SET NULL;
UPDATE agents SET role_id = (SELECT r.id FROM roles r WHERE r.key = CASE agents.name
  WHEN 'junior-dev' THEN 'backend'
  WHEN 'dev' THEN 'backend'
  WHEN 'senior-dev' THEN 'backend'
  WHEN 'backend-dev' THEN 'backend'
  WHEN 'frontend-dev' THEN 'frontend'
  WHEN 'test-fixer' THEN 'qa'
  WHEN 'reviewer' THEN 'devlead'
  WHEN 'senior-reviewer' THEN 'devlead'
  WHEN 'lead' THEN 'techlead'
  END);`,
  },
  {
    version: 15,
    name: "task_parent_id",
    // подзадача — обычная задача; parent_id — id задачи того же проекта (существование и глубину проверяет доска)
    sql: `ALTER TABLE tasks ADD COLUMN parent_id TEXT;
CREATE INDEX tasks_parent ON tasks (project_id, parent_id);`,
  },
  {
    version: 16,
    name: "model_gpt6_astra",
    // движок codex: модель по умолчанию у владельца; цены неизвестны — 0. Есть запись — не трогаем
    sql: `INSERT OR IGNORE INTO models (provider, model_id, engine, name, tier, connection) VALUES
  ('openai', 'gpt-6-astra', 'codex', 'GPT-6 Astra', 'strong', 'cli');`,
  },
  {
    version: 17,
    name: "plan_kind_task",
    // SQLite не меняет CHECK: таблица plans пересобирается. Миграция идёт в транзакции с foreign_keys = ON,
    // поэтому DROP TABLE plans срабатывает как удаление строк: у задач и вопросов plan_id обнуляется,
    // предложения базы знаний удаляются каскадом. Ссылки сохраняются заранее и возвращаются после пересборки.
    sql: `CREATE TABLE plans_v17 (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  goal TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','ready','approved','discarded','failed','stopped')),
  engine TEXT NOT NULL,
  model TEXT,
  max_turns INTEGER NOT NULL,
  run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  summary TEXT NOT NULL DEFAULT '',
  questions TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  file_errors TEXT NOT NULL DEFAULT '[]',
  created TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  updated TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'tasks' CHECK (kind IN ('tasks','kb_draft','task'))
);
INSERT INTO plans_v17 (id, project_id, goal, status, engine, model, max_turns, run_id, summary, questions, error, file_errors, created, updated, kind)
  SELECT id, project_id, goal, status, engine, model, max_turns, run_id, summary, questions, error, file_errors, created, updated, kind FROM plans;
CREATE TABLE m17_task_plans AS SELECT project_id, id, plan_id FROM tasks WHERE plan_id IS NOT NULL;
CREATE TABLE m17_question_plans AS SELECT id, plan_id FROM kb_questions WHERE plan_id IS NOT NULL;
CREATE TABLE m17_proposals AS SELECT * FROM kb_proposals;
DROP TABLE plans;
ALTER TABLE plans_v17 RENAME TO plans;
CREATE INDEX plans_project ON plans (project_id, id);
CREATE UNIQUE INDEX plans_one_running ON plans (project_id) WHERE status = 'running';
INSERT OR IGNORE INTO kb_proposals SELECT * FROM m17_proposals;
UPDATE tasks SET plan_id = (SELECT m.plan_id FROM m17_task_plans m WHERE m.project_id = tasks.project_id AND m.id = tasks.id)
  WHERE EXISTS (SELECT 1 FROM m17_task_plans m WHERE m.project_id = tasks.project_id AND m.id = tasks.id);
UPDATE kb_questions SET plan_id = (SELECT m.plan_id FROM m17_question_plans m WHERE m.id = kb_questions.id)
  WHERE EXISTS (SELECT 1 FROM m17_question_plans m WHERE m.id = kb_questions.id);
DROP TABLE m17_task_plans;
DROP TABLE m17_question_plans;
DROP TABLE m17_proposals;`,
  },
  {
    version: 18,
    name: "task_ratings",
    // звёзды владельца и проверяющего; кого оценили — последний удачный запуск исполнителя на момент оценки.
    // Одна оценка на задачу от одного оценщика: повторная заменяет (UNIQUE + ON CONFLICT в db/ratings.ts).
    sql: `CREATE TABLE task_ratings (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  by_kind TEXT NOT NULL CHECK (by_kind IN ('owner','reviewer')),
  by_name TEXT NOT NULL,
  stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  text TEXT NOT NULL DEFAULT '',
  time TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL,
  engine TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE,
  UNIQUE (project_id, task_id, by_kind, by_name)
);
CREATE INDEX task_ratings_agent ON task_ratings (agent_id);`,
  },
  {
    version: 19,
    name: "project_agent_pick",
    // выбор агента безымянным исполнителем: off — как раньше; area_roles — JSON «область → ключ роли»,
    // пустая строка — таблица по умолчанию (DEFAULT_AREA_ROLES в shared)
    sql: `ALTER TABLE projects ADD COLUMN agent_pick TEXT NOT NULL DEFAULT 'off' CHECK (agent_pick IN ('off','role','rotate'));
ALTER TABLE projects ADD COLUMN area_roles TEXT NOT NULL DEFAULT '';`,
  },
  {
    version: 20,
    name: "launches",
    // запуск дня — один на весь сервис: не больше одного running; задачи дня — отмеченные владельцем (picked)
    // и добавленные как зависимые (dependent). Число исполнителей по умолчанию — настройка `launch` в settings.
    sql: `CREATE TABLE launches (
  id INTEGER PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('running','finished','stopped')),
  concurrency INTEGER NOT NULL,
  started TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  finished TEXT,
  reason TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX launches_one_running ON launches (status) WHERE status = 'running';
CREATE TABLE launch_tasks (
  launch_id INTEGER NOT NULL REFERENCES launches(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('picked','dependent')),
  added TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  PRIMARY KEY (launch_id, project_id, task_id)
);
CREATE INDEX launch_tasks_project ON launch_tasks (project_id);`,
  },
  {
    version: 21,
    name: "kb_links",
    // ссылки [[...]] из тел страниц и задач. from_id и to_id — текст: id страницы и агента числом, у задачи — её ID.
    // to_id NULL — пустая ссылка. target_key — ключ сравнения с заголовком страницы (без регистра и пробелов
    // по краям; считается в коде — lower() SQLite не знает кириллицы). Разбор ссылок — код, а не SQL, поэтому
    // существующие страницы и задачи проекта разбираются при первом обращении к ссылкам проекта
    // (kb/links.ts, ensureLinks); проект с готовыми ссылками записан в kb_links_indexed.
    sql: `CREATE TABLE kb_links (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  from_kind TEXT NOT NULL CHECK (from_kind IN ('page','task')),
  from_id TEXT NOT NULL,
  to_kind TEXT NOT NULL CHECK (to_kind IN ('page','task','agent')),
  target TEXT NOT NULL,
  target_key TEXT NOT NULL,
  label TEXT,
  pos INTEGER NOT NULL DEFAULT 0,
  pos_end INTEGER NOT NULL DEFAULT 0,
  to_id TEXT
);
CREATE INDEX kb_links_from ON kb_links (project_id, from_kind, from_id);
CREATE INDEX kb_links_to ON kb_links (project_id, to_kind, to_id);
CREATE TABLE kb_links_indexed (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE
);`,
  },
  {
    version: 22,
    name: "models_antigravity",
    // движок antigravity (agy, Google AI Pro): модели Gemini 4 и 3.8 Flash; провайдер google, как у движка gemini, —
    // id другие, (provider, model_id) не совпадает с gemini-2.5-*. Цены неизвестны — 0; уровень четырёх Gemini 4
    // владелец выставит сам. Есть запись — не трогаем
    sql: `INSERT OR IGNORE INTO models (provider, model_id, engine, name, tier, connection) VALUES
  ('google', 'gemini-4-neon-high', 'antigravity', 'Gemini 4 Neon', NULL, 'cli'),
  ('google', 'gemini-4-carbon-high', 'antigravity', 'Gemini 4 Carbon', NULL, 'cli'),
  ('google', 'gemini-4-argon-high', 'antigravity', 'Gemini 4 Argon', NULL, 'cli'),
  ('google', 'gemini-4-hydrogen-high', 'antigravity', 'Gemini 4 Hydrogen', NULL, 'cli'),
  ('google', 'gemini-3.8-flash-medium', 'antigravity', 'Gemini 3.8 Flash', 'cheap', 'cli');`,
  },
  {
    version: 23,
    name: "project_check_fast",
    // быстрая проверка исполнителя на закрытии задачи; пусто — как раньше, полный check
    sql: `ALTER TABLE projects ADD COLUMN check_fast TEXT NOT NULL DEFAULT '';`,
  },
  {
    version: 24,
    name: "models_remove_gemini",
    // движка gemini (Gemini CLI) больше нет — модели Gemini работают через antigravity. Архива у моделей нет,
    // поэтому модели движка gemini удаляются, если на них не ссылается агент; запуски, расход и лимиты
    // хранят движок и модель текстом и не трогаются — старый расход показывается как раньше
    sql: `DELETE FROM models WHERE engine = 'gemini'
  AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.engine = 'gemini' AND a.model = models.model_id);`,
  },
  {
    version: 25,
    name: "plan_swarm",
    // рой быстрой задачи: parallel — исполнителей одновременно (старые планы — 1, без роя); approved_at — когда
    // утверждён (старые — NULL); swarm_finished — когда влита последняя подзадача роя
    sql: `ALTER TABLE plans ADD COLUMN parallel INTEGER NOT NULL DEFAULT 1;
ALTER TABLE plans ADD COLUMN approved_at TEXT;
ALTER TABLE plans ADD COLUMN swarm_finished TEXT;`,
  },
  {
    version: 26,
    name: "plan_title",
    // короткое название плана (до 60 символов). Старые планы — первая фраза цели, обрезанная по слову
    // (то же правило, что titleFromText в planning/title.ts)
    sql: `ALTER TABLE plans ADD COLUMN title TEXT NOT NULL DEFAULT '';
UPDATE plans SET title = trim(replace(replace(replace(replace(replace(replace(replace(goal, char(13), ''), char(10), '. '), char(9), ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '));
UPDATE plans SET title = substr(title, 1, min(coalesce(nullif(instr(title, '. '), 0), 1000000000), coalesce(nullif(instr(title, '! '), 0), 1000000000), coalesce(nullif(instr(title, '? '), 0), 1000000000)) - 1)
  WHERE min(coalesce(nullif(instr(title, '. '), 0), 1000000000), coalesce(nullif(instr(title, '! '), 0), 1000000000), coalesce(nullif(instr(title, '? '), 0), 1000000000)) < 1000000000;
UPDATE plans SET title = trim(rtrim(title, ' .,;:!?—-'));
UPDATE plans SET title = CASE WHEN substr(title, 61, 1) = ' ' THEN substr(title, 1, 60)
  ELSE coalesce(nullif(trim(rtrim(substr(title, 1, 60), replace(substr(title, 1, 60), ' ', ''))), ''), substr(title, 1, 60)) END
  WHERE length(title) > 60;
UPDATE plans SET title = trim(rtrim(title, ' .,;:!?—-'));
UPDATE plans SET title = coalesce(nullif(trim(substr(goal, 1, 60)), ''), 'План №' || id) WHERE title = '';`,
  },
  {
    version: 27,
    name: "task_estimate",
    // оценка lead в минутах работы одного исполнителя; NULL — оценки нет (старые задачи)
    sql: `ALTER TABLE tasks ADD COLUMN estimate_min INTEGER;`,
  },
  {
    version: 28,
    name: "project_auto_start",
    // «Сразу запускать исполнителя»: новая задача (создана, снята с черновика, снята с паузы) сразу запускает
    // исполнителя, если он нужен; 0 — как раньше, ждать кнопки
    sql: `ALTER TABLE projects ADD COLUMN auto_start INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    version: 29,
    name: "orchestra",
    // оркестр: обсуждение цели ролями по сборкам чата; каскадное удаление от проекта вниз,
    // plan_id -> plans ON DELETE SET NULL, таблицу plans не трогаем
    sql: `CREATE TABLE orchestras (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  goal TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','paused','summary','approved','swarm','done','stopped','failed')),
  autopilot INTEGER NOT NULL DEFAULT 0 CHECK (autopilot IN (0, 1)),
  autopilot_swarm INTEGER NOT NULL DEFAULT 0 CHECK (autopilot_swarm IN (0, 1)),
  max_rounds INTEGER NOT NULL DEFAULT 12 CHECK (max_rounds BETWEEN 1 AND 50),
  max_cost REAL NOT NULL DEFAULT 5 CHECK (max_cost > 0),
  plan_id INTEGER REFERENCES plans(id) ON DELETE SET NULL,
  main_task_id TEXT,
  created TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  updated TEXT NOT NULL
);
CREATE INDEX orchestras_project ON orchestras (project_id, id);
CREATE TABLE orchestra_builds (
  id INTEGER PRIMARY KEY,
  orchestra_id INTEGER NOT NULL REFERENCES orchestras(id) ON DELETE CASCADE,
  number INTEGER NOT NULL CHECK (number >= 1),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','paused','summary','approved','rebuilt','stopped')),
  summary TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  updated TEXT NOT NULL,
  UNIQUE (orchestra_id, number)
);
CREATE TABLE orchestra_roles (
  id INTEGER PRIMARY KEY,
  build_id INTEGER NOT NULL REFERENCES orchestra_builds(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  rights TEXT NOT NULL CHECK (rights IN ('lead','worker','reviewer')),
  instruction TEXT NOT NULL DEFAULT '',
  agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL,
  phase TEXT NOT NULL CHECK (phase IN ('need','build','curate','review')),
  knowledge TEXT NOT NULL DEFAULT '[]',
  from_role TEXT,
  UNIQUE (build_id, key)
);
CREATE TABLE orchestra_messages (
  id INTEGER PRIMARY KEY,
  build_id INTEGER NOT NULL REFERENCES orchestra_builds(id) ON DELETE CASCADE,
  author TEXT NOT NULL,
  "to" TEXT NOT NULL DEFAULT '[]',
  kind TEXT NOT NULL CHECK (kind IN ('message','question','decision','task','system')),
  text TEXT NOT NULL,
  reply_to INTEGER REFERENCES orchestra_messages(id) ON DELETE SET NULL,
  blocking INTEGER NOT NULL DEFAULT 0 CHECK (blocking IN (0, 1)),
  round INTEGER NOT NULL DEFAULT 0 CHECK (round >= 0),
  run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  created TEXT NOT NULL -- YYYY-MM-DD HH:MM:SS
);
CREATE INDEX orchestra_messages_build ON orchestra_messages (build_id, id);`,
  },
  {
    version: 30,
    name: "run_pid",
    // pid процесса движка (группа процессов = pid): после падения сервиса по нему находим и снимаем сироту.
    // Старые запуски — NULL: их процессов по записи не найти.
    sql: `ALTER TABLE runs ADD COLUMN pid INTEGER;`,
  },
  {
    version: 31,
    name: "limit_snapshots",
    // снимки окон лимита подписки из потока движка (rate_limit_event): доля 0..1 и время сброса окна;
    // run_id — запуск, из которого пришёл снимок (NULL — запуск удалён)
    sql: `CREATE TABLE limit_snapshots (
  id INTEGER PRIMARY KEY,
  engine TEXT NOT NULL,
  window TEXT NOT NULL,
  utilization REAL NOT NULL CHECK (utilization >= 0),
  resets_at TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  time TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL
);
CREATE INDEX limit_snapshots_engine_window_time ON limit_snapshots (engine, window, time);`,
  },
  {
    version: 32,
    name: "orchestra_result",
    // итог чата оркестра: ТЗ, контракт и план задач сборки, отчёт оркестра,
    // задача, о которой спрашивает исполнитель (NULL — обычное сообщение чата)
    sql: `ALTER TABLE orchestra_builds ADD COLUMN spec TEXT NOT NULL DEFAULT '';
ALTER TABLE orchestra_builds ADD COLUMN contract TEXT NOT NULL DEFAULT '';
ALTER TABLE orchestra_builds ADD COLUMN plan_id INTEGER REFERENCES plans(id) ON DELETE SET NULL;
ALTER TABLE orchestras ADD COLUMN report TEXT NOT NULL DEFAULT '';
ALTER TABLE orchestra_messages ADD COLUMN task_id TEXT;`,
  },
  {
    version: 33,
    name: "orchestra_kind",
    sql: `ALTER TABLE orchestras ADD COLUMN kind TEXT NOT NULL DEFAULT 'build' CHECK (kind IN ('build','idea'));
ALTER TABLE orchestras ADD COLUMN source_id INTEGER REFERENCES orchestras(id) ON DELETE SET NULL;`,
  },
  {
    version: 34,
    name: "project_push_after_merge",
    // синхронизация с origin: перед слиянием подтянуть основную ветку, после — отправить
    sql: `ALTER TABLE projects ADD COLUMN push_after_merge INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    version: 35,
    name: "notifications",
    // лента уведомлений; channels — JSON-массив каналов, куда отправлено; правила — ключ `notifications` в settings
    sql: `CREATE TABLE notifications (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('hold_question','failed','ready_to_accept','merged','quota_warn','runners_idle','orchestra_waiting')),
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  url TEXT NOT NULL,
  time TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  read INTEGER NOT NULL DEFAULT 0 CHECK (read IN (0, 1)),
  channels TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX notifications_read_id ON notifications (read, id DESC);
CREATE INDEX notifications_project_id ON notifications (project_id, id DESC);
CREATE INDEX notifications_task ON notifications (project_id, task_id, id DESC);`,
  },
  {
    version: 36,
    name: "task_questions",
    // вопрос текущей паузы агента (sheber ask): одна строка, варианты — JSON-массив строк, пояснение отдельно;
    // строка живёт, пока задача на этой паузе: снятие с паузы и ответ её удаляют. Старые паузы — без строки.
    sql: `CREATE TABLE task_questions (
  project_id INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  question TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]',
  details TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL,
  PRIMARY KEY (project_id, task_id),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE
);`,
  },
  {
    version: 37,
    name: "model_prices",
    // usage.cost_source — откуда цена: engine (сообщил движок), catalog (по каталогу), none (цены нет).
    // Цены каталога (USD за 1 млн токенов) — только моделям с четырьмя нулями: введённые владельцем не трогаем.
    // Затем старые записи usage с cost_usd = 0 и токенами пересчитываются по каталогу (runs.engine → провайдер + usage.model).
    sql: `ALTER TABLE usage ADD COLUMN cost_source TEXT NOT NULL DEFAULT 'engine' CHECK (cost_source IN ('engine','catalog','none'));
UPDATE usage SET cost_source = 'none' WHERE cost_usd = 0;
CREATE TEMP TABLE price_seed (provider TEXT, model_id TEXT, pi REAL, po REAL, pcr REAL, pcw REAL);
INSERT INTO price_seed VALUES
  ('anthropic', 'claude-opus-5-5', 4, 20, 0.20, 5),
  ('anthropic', 'claude-sonnet-5-5', 2, 10, 0.20, 2.50),
  ('anthropic', 'claude-haiku-5-5', 0.10, 0.50, 0.01, 0.125),
  ('openai', 'gpt-6-astra', 10, 50, 1.00, 12.50),
  ('google', 'gemini-4-argon-high', 2.00, 10.00, 0.10, 0),
  ('google', 'gemini-4-hydrogen-high', 2.70, 13.50, 0.135, 0),
  ('google', 'gemini-4-carbon-high', 1.50, 7.50, 0.075, 0),
  ('google', 'gemini-3.8-flash-medium', 0.75, 3.75, 0, 0);
UPDATE models SET
  price_input = (SELECT pi FROM price_seed p WHERE p.provider = models.provider AND p.model_id = models.model_id),
  price_output = (SELECT po FROM price_seed p WHERE p.provider = models.provider AND p.model_id = models.model_id),
  price_cache_read = (SELECT pcr FROM price_seed p WHERE p.provider = models.provider AND p.model_id = models.model_id),
  price_cache_write = (SELECT pcw FROM price_seed p WHERE p.provider = models.provider AND p.model_id = models.model_id)
WHERE price_input = 0 AND price_output = 0 AND price_cache_read = 0 AND price_cache_write = 0
  AND EXISTS (SELECT 1 FROM price_seed p WHERE p.provider = models.provider AND p.model_id = models.model_id);
DROP TABLE price_seed;
UPDATE usage SET
  cost_usd = ROUND((usage.input * m.price_input + usage.output * m.price_output + usage.cache_read * m.price_cache_read + usage.cache_write * m.price_cache_write) / 1000000.0, 4),
  cost_source = 'catalog'
FROM runs r, models m
WHERE r.id = usage.run_id AND m.model_id = usage.model
  AND m.provider = CASE r.engine WHEN 'claude' THEN 'anthropic' WHEN 'gemini' THEN 'google' WHEN 'codex' THEN 'openai' WHEN 'antigravity' THEN 'google' ELSE r.engine END
  AND usage.cost_usd = 0 AND usage.input + usage.output + usage.cache_read + usage.cache_write > 0
  AND (m.price_input <> 0 OR m.price_output <> 0 OR m.price_cache_read <> 0 OR m.price_cache_write <> 0);`,
  },
  {
    version: 38,
    name: "kb_page_role_sources",
    // role — ключ роли-владельца страницы (null — без роли); sources — JSON-массив путей репозитория, из которых страница наполняется.
    sql: `ALTER TABLE kb_pages ADD COLUMN role TEXT;
ALTER TABLE kb_pages ADD COLUMN sources TEXT NOT NULL DEFAULT '[]';`,
  },
  {
    version: 39,
    name: "kb_upkeep_from_task",
    // Правки базы из задачи: у предложения plan_id становится необязательным, появляется task_id (ID задачи).
    // SQLite не снимает NOT NULL — kb_proposals пересобирается; на неё внешних ключей нет, старые строки переносятся как есть.
    // kb_pages.stale_by — ID задачи, тронувшей пути-источники страницы без её правки (null — страница свежая).
    // projects.kb_upkeep — как применять правки из задачи после влития: apply — сразу новой версией, propose — предложением.
    sql: `CREATE TABLE kb_proposals_v39 (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  plan_id INTEGER REFERENCES plans(id) ON DELETE CASCADE,
  page_id INTEGER REFERENCES kb_pages(id) ON DELETE SET NULL,
  file TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL,
  parent_id INTEGER, body TEXT NOT NULL, base_version INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
  created TEXT NOT NULL, decided TEXT,
  task_id TEXT
);
INSERT INTO kb_proposals_v39 (id, project_id, plan_id, page_id, file, title, kind, parent_id, body, base_version, status, created, decided)
  SELECT id, project_id, plan_id, page_id, file, title, kind, parent_id, body, base_version, status, created, decided FROM kb_proposals;
DROP TABLE kb_proposals;
ALTER TABLE kb_proposals_v39 RENAME TO kb_proposals;
CREATE INDEX kb_proposals_plan ON kb_proposals (plan_id, id);
ALTER TABLE kb_pages ADD COLUMN stale_by TEXT;
ALTER TABLE projects ADD COLUMN kb_upkeep TEXT NOT NULL DEFAULT 'apply' CHECK (kb_upkeep IN ('apply','propose'));`,
  },
  {
    version: 40,
    name: "plan_kind_kb_fill",
    // «Наполнить базу»: вид плана kb_fill; у предложений — роль и пути-источники. Потолок расхода плана
    // (budget_usd, NULL — без потолка) и состояние разделов (fill — JSON-массив) — в plan_kb_fill, у прочих планов строки нет.
    // CHECK не меняется — plans пересобирается как в миграции 17 с теми же колонками: DROP TABLE при foreign_keys = ON
    // обнуляет plan_id у задач, вопросов, оркестров и сборок и каскадом удаляет предложения, поэтому ссылки сохраняются заранее.
    sql: `ALTER TABLE kb_proposals ADD COLUMN role TEXT;
ALTER TABLE kb_proposals ADD COLUMN sources TEXT NOT NULL DEFAULT '[]';
CREATE TABLE plans_v40 (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  goal TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','ready','approved','discarded','failed','stopped')),
  engine TEXT NOT NULL,
  model TEXT,
  max_turns INTEGER NOT NULL,
  run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  summary TEXT NOT NULL DEFAULT '',
  questions TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  file_errors TEXT NOT NULL DEFAULT '[]',
  created TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  updated TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'tasks' CHECK (kind IN ('tasks','kb_draft','task','kb_fill')),
  parallel INTEGER NOT NULL DEFAULT 1,
  approved_at TEXT,
  swarm_finished TEXT,
  title TEXT NOT NULL DEFAULT ''
);
INSERT INTO plans_v40 (id, project_id, goal, status, engine, model, max_turns, run_id, summary, questions, error, file_errors, created, updated, kind, parallel, approved_at, swarm_finished, title)
  SELECT id, project_id, goal, status, engine, model, max_turns, run_id, summary, questions, error, file_errors, created, updated, kind, parallel, approved_at, swarm_finished, title FROM plans;
CREATE TABLE m40_task_plans AS SELECT project_id, id, plan_id FROM tasks WHERE plan_id IS NOT NULL;
CREATE TABLE m40_question_plans AS SELECT id, plan_id FROM kb_questions WHERE plan_id IS NOT NULL;
CREATE TABLE m40_orchestra_plans AS SELECT id, plan_id FROM orchestras WHERE plan_id IS NOT NULL;
CREATE TABLE m40_build_plans AS SELECT id, plan_id FROM orchestra_builds WHERE plan_id IS NOT NULL;
CREATE TABLE m40_proposals AS SELECT * FROM kb_proposals;
DROP TABLE plans;
ALTER TABLE plans_v40 RENAME TO plans;
CREATE INDEX plans_project ON plans (project_id, id);
CREATE UNIQUE INDEX plans_one_running ON plans (project_id) WHERE status = 'running';
INSERT OR IGNORE INTO kb_proposals SELECT * FROM m40_proposals;
UPDATE tasks SET plan_id = (SELECT m.plan_id FROM m40_task_plans m WHERE m.project_id = tasks.project_id AND m.id = tasks.id)
  WHERE EXISTS (SELECT 1 FROM m40_task_plans m WHERE m.project_id = tasks.project_id AND m.id = tasks.id);
UPDATE kb_questions SET plan_id = (SELECT m.plan_id FROM m40_question_plans m WHERE m.id = kb_questions.id)
  WHERE EXISTS (SELECT 1 FROM m40_question_plans m WHERE m.id = kb_questions.id);
UPDATE orchestras SET plan_id = (SELECT m.plan_id FROM m40_orchestra_plans m WHERE m.id = orchestras.id)
  WHERE EXISTS (SELECT 1 FROM m40_orchestra_plans m WHERE m.id = orchestras.id);
UPDATE orchestra_builds SET plan_id = (SELECT m.plan_id FROM m40_build_plans m WHERE m.id = orchestra_builds.id)
  WHERE EXISTS (SELECT 1 FROM m40_build_plans m WHERE m.id = orchestra_builds.id);
DROP TABLE m40_task_plans;
DROP TABLE m40_question_plans;
DROP TABLE m40_orchestra_plans;
DROP TABLE m40_build_plans;
DROP TABLE m40_proposals;
CREATE TABLE plan_kb_fill (
  plan_id INTEGER PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE,
  budget_usd REAL CHECK (budget_usd IS NULL OR budget_usd > 0),
  fill TEXT NOT NULL DEFAULT '[]'
);`,
  },
  {
    version: 41,
    name: "project_clone_paths",
    sql: "ALTER TABLE projects ADD COLUMN clone_paths TEXT NOT NULL DEFAULT '[]';",
  },
  {
    version: 42,
    name: "usage_reconcile",
    // сверка расхода с ccusage: день (местное время, как runs.started), движок, наша цена, цена ccusage,
    // расхождение в процентах от ccusage (NULL — у ccusage за день 0); повторная сверка дня перезаписывает строку
    sql: `CREATE TABLE usage_reconcile (
  day TEXT NOT NULL, -- YYYY-MM-DD
  engine TEXT NOT NULL,
  ours_usd REAL NOT NULL,
  ccusage_usd REAL NOT NULL,
  diff_pct REAL,
  checked TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  PRIMARY KEY (day, engine)
);`,
  },
  {
    version: 43,
    name: "review_lenses",
    // линзы проекта и порог сложности; у задачи — флаг «линзы идут» и находки последнего раунда (NULL — не смотрели)
    sql: `ALTER TABLE projects ADD COLUMN review_lenses TEXT NOT NULL DEFAULT '["security","errors","tests"]';
ALTER TABLE projects ADD COLUMN review_lenses_from TEXT NOT NULL DEFAULT 'hard' CHECK (review_lenses_from IN ('easy','normal','hard'));
ALTER TABLE tasks ADD COLUMN lenses_pending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN lens_findings TEXT;`,
  },
  {
    version: 44,
    name: "audit_log",
    // журнал действий с цепочкой хешей: только вставка; project_id без внешнего ключа с каскадом, чтобы удаление проекта не ломало цепочку
    sql: `CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  project_id INTEGER,
  details TEXT NOT NULL DEFAULT '{}',
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE INDEX audit_log_project_id ON audit_log (project_id, id DESC);
CREATE INDEX audit_log_actor_id ON audit_log (actor, id DESC);
CREATE INDEX audit_log_at ON audit_log (at);`,
  },
  {
    version: 45,
    name: "project_append_only",
    // файлы «только дописывать»: пересечение задач только по ним не держит задачу (core/rules.ts)
    sql: "ALTER TABLE projects ADD COLUMN append_only TEXT NOT NULL DEFAULT '[]';",
  },
  {
    version: 46,
    name: "run_engine_session",
    // идентификатор сессии CLI движка в запуске: по нему после ответа владельца продолжают ту же сессию (--resume)
    sql: "ALTER TABLE runs ADD COLUMN engine_session_id TEXT;",
  },
];
