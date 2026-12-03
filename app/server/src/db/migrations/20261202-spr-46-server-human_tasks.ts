// Задачи для человека (docs/TEAM-CHAT.md, этап 4 «Команда»; SPR-46-SERVER-HUMAN_TASKS).
// kind: ai — делает исполнитель-агент (как раньше, по умолчанию), human — человек: без ветки, проверки, линз и слияния.
// assignee_user_id — кому назначена (users.id), closed_by — кто закрыл (users.id).
// Без REFERENCES: на новой базе этот файл идёт по имени раньше 20261202-spr-46-server-users, где создаётся users.
export const sql = `ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'ai' CHECK (kind IN ('ai', 'human'));
ALTER TABLE tasks ADD COLUMN assignee_user_id INTEGER;
ALTER TABLE tasks ADD COLUMN closed_by INTEGER;
CREATE INDEX tasks_assignee ON tasks (assignee_user_id) WHERE assignee_user_id IS NOT NULL;`;
