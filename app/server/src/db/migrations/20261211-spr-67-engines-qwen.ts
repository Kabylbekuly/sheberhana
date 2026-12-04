// Движок qwen (Qwen Code, подписка Qwen): модели каталога из `qwen --list-models` на 04.12.2026.
// Цена 0 — расход по подписке, как у Fable и Gemini 4 Neon. Агентов не создаём: какую роль отдать Qwen, решает владелец.
// Уже добавленные вручную (provider, model_id) не трогаем.
export const sql = `
INSERT OR IGNORE INTO models (provider, model_id, engine, name, tier, connection) VALUES
  ('qwen', 'qwen4-max', 'qwen', 'Qwen4 Max', 'strong', 'cli'),
  ('qwen', 'qwen3.8-max', 'qwen', 'Qwen3.8 Max', 'mid', 'cli'),
  ('qwen', 'qwen3.8-flash', 'qwen', 'Qwen3.8 Flash', 'cheap', 'cli');
`;
