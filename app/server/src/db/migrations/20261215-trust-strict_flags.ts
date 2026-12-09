// Доверять агенту по умолчанию (решение владельца 09.12.2026, журнал помех № 2, 8, 9, 26, 27): строгость — галочками
// задачи. strict_tests — проверка check при done и тесты в очереди слияния; strict_security — линза security и строгий
// профиль песочницы; verify_agent — проверка вторым агентом. 0 у всех — задача на доверии (старые задачи тоже).
export const sql = `ALTER TABLE tasks ADD COLUMN strict_tests INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN strict_security INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN verify_agent INTEGER NOT NULL DEFAULT 0;`;
