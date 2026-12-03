import type { DatabaseSync } from "node:sqlite";

// Расход чатов: сумма usage.cost_usd по запускам, на которые ссылаются сообщения чата.

type Row = Record<string, unknown>;

/** chatSpentUsd для нескольких чатов одним запросом; чат без запусков — 0. */
export function chatsSpentUsd(db: DatabaseSync, chatIds: number[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const id of chatIds) out.set(id, 0);
  if (chatIds.length === 0) return out;
  const rows = db
    .prepare(
      `SELECT r.chat_id, SUM(u.cost_usd) AS total
       FROM (SELECT DISTINCT chat_id, run_id FROM chat_messages
             WHERE run_id IS NOT NULL AND chat_id IN (SELECT value FROM json_each(?))) r
       JOIN usage u ON u.run_id = r.run_id
       GROUP BY r.chat_id`,
    )
    .all(JSON.stringify(chatIds)) as Row[];
  for (const r of rows) out.set(Number(r.chat_id), Math.round(Number(r.total) * 1_000_000) / 1_000_000);
  return out;
}

/** Сумма usage.cost_usd по уникальным run_id сообщений чата. */
export function chatSpentUsd(db: DatabaseSync, chatId: number): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(u.cost_usd), 0) AS total
       FROM usage u
       WHERE u.run_id IN (
         SELECT DISTINCT run_id FROM chat_messages WHERE chat_id = ? AND run_id IS NOT NULL
       )`,
    )
    .get(chatId) as Row;
  return Math.round(Number(row.total) * 1_000_000) / 1_000_000;
}
