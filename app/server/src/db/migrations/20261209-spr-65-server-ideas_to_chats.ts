// Этап 5 docs/REBUILD-PLAN.md (SPR-65): обсуждения раздела «Идеи» переезжают в чаты проекта только для чтения.
// chats.source — откуда чат (`idea:<id оркестра>`, у прочих NULL); chats.read_only — запись в чат закрыта.
// Каждая идея (orchestras.kind = 'idea') → чат того же проекта; сообщения — по сборкам и порядку id, с исходным временем:
//   owner → owner; роль (любой другой автор, кроме orchestrator, ключ вида [a-z][a-z0-9-]*) → role:<ключ> + role_key;
//   orchestrator и всё, что не разобрать, → system. Итог идеи (orchestras.report) — последним сообщением system.
// Старые таблицы оркестров не трогаем (их удаление — отдельной задачей). Оркестры kind = 'build' не переносятся.
export const sql = `ALTER TABLE chats ADD COLUMN source TEXT;
ALTER TABLE chats ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0;
CREATE INDEX chats_source ON chats (project_id, source);
INSERT INTO chats (project_id, title, agent_id, answered_id, archived_at, created, updated, source, read_only)
SELECT o.project_id,
  'Идея: ' || substr(COALESCE(NULLIF(trim(CASE WHEN instr(o.goal, char(10)) > 0
      THEN substr(o.goal, 1, instr(o.goal, char(10)) - 1) ELSE o.goal END), ''), 'без названия'), 1, 80),
  NULL, 0, NULL, o.created, o.updated, 'idea:' || o.id, 1
FROM orchestras o WHERE o.kind = 'idea' ORDER BY o.id;
INSERT INTO chat_messages (chat_id, author, role_key, model, kind, text, run_id, created)
SELECT c.id,
  CASE WHEN m.author = 'owner' THEN 'owner'
       WHEN m.author <> 'orchestrator' AND m.author GLOB '[a-z]*' AND m.author NOT GLOB '*[^a-z0-9-]*' THEN 'role:' || m.author
       ELSE 'system' END,
  CASE WHEN m.author <> 'owner' AND m.author <> 'orchestrator' AND m.author GLOB '[a-z]*' AND m.author NOT GLOB '*[^a-z0-9-]*'
       THEN m.author ELSE NULL END,
  NULL,
  CASE WHEN m.author = 'orchestrator' OR m.kind = 'system' THEN 'system' ELSE 'message' END,
  substr(m.text, 1, 100000), NULL, m.created
FROM orchestra_messages m
JOIN orchestra_builds b ON b.id = m.build_id
JOIN orchestras o ON o.id = b.orchestra_id AND o.kind = 'idea'
JOIN chats c ON c.source = 'idea:' || o.id
ORDER BY o.id, b.number, m.id;
INSERT INTO chat_messages (chat_id, author, role_key, model, kind, text, run_id, created)
SELECT c.id, 'system', NULL, NULL, 'system', substr('Итог идеи\n\n' || o.report, 1, 100000), NULL, o.updated
FROM orchestras o JOIN chats c ON c.source = 'idea:' || o.id
WHERE o.kind = 'idea' AND trim(o.report) <> '';
`;
