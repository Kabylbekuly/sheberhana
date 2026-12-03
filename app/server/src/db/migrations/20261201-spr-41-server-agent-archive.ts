// Архив агентов: archived_at — когда агента убрали в архив. Строка остаётся: на неё ссылаются запуски, рейтинг и история.
export const sql = `ALTER TABLE agents ADD COLUMN archived_at TEXT;`;
