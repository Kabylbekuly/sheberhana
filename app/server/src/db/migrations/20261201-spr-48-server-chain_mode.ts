// Режим цепочки проекта: зависимая задача стартует от ветки невлитой предыдущей, линзы и слияние — в конце цепочки.
// По умолчанию выключен: старые проекты работают как раньше.
export const sql = `ALTER TABLE projects ADD COLUMN chain_mode INTEGER NOT NULL DEFAULT 0 CHECK (chain_mode IN (0, 1));`;
