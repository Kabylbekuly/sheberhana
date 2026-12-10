// аккаунт движка у запуска и снимков лимитов: у прежних строк — default
export const sql = `
ALTER TABLE runs ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE limit_snapshots ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default';
`;
