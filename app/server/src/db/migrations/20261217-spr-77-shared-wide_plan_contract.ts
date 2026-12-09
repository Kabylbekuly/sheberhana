// несколько идущих планов в одном проекте: уникальный индекс заменяется обычным
export const sql = `DROP INDEX IF EXISTS plans_one_running;
CREATE INDEX IF NOT EXISTS plans_running ON plans (project_id) WHERE status = 'running';`;
