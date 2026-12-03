import type { DatabaseSync } from "node:sqlite";
import { McpKeySchema, McpRequestSchema } from "@sheberhana/shared";
import type { CreateMcpKey, McpKey, McpKeyCreated, McpRequest, McpRequestStatus, UpdateMcpKey } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { mcpKeyHash, newMcpKey } from "../token.ts";

// Личные ключи MCP (таблица mcp_keys) и запросы внешних ИИ на подтверждение (mcp_requests).

type Row = Record<string, unknown>;

function toKey(row: Row): McpKey {
  return McpKeySchema.parse({
    id: row.id,
    name: row.name,
    level: row.level,
    mode: row.mode,
    created: row.created,
    last_used: row.last_used ?? null,
  });
}

function parseArgs(v: unknown): Record<string, unknown> {
  try {
    const a: unknown = JSON.parse(String(v ?? "{}"));
    return a && typeof a === "object" && !Array.isArray(a) ? (a as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toRequest(row: Row): McpRequest {
  return McpRequestSchema.parse({
    id: row.id,
    key_id: row.key_id ?? null,
    key_name: row.key_name,
    tool: row.tool,
    args: parseArgs(row.args),
    project_id: row.project_id ?? null,
    status: row.status,
    result: row.result ?? "",
    created: row.created,
    decided: row.decided ?? null,
  });
}

/** Создаёт ключ; в базе — только хеш, сам ключ возвращается один раз. */
export function createMcpKey(db: DatabaseSync, input: CreateMcpKey, now: Date = new Date()): McpKeyCreated {
  const key = newMcpKey();
  const row = db
    .prepare("INSERT INTO mcp_keys (name, key_hash, level, mode, created) VALUES (?, ?, ?, ?, ?) RETURNING *")
    .get(input.name, mcpKeyHash(key), input.level, input.mode, nowSecond(now)) as Row;
  return { ...toKey(row), key };
}

/**
 * Ключ хода чата (SPR-59-SERVER-CHAT_BRIDGE): привязан к проекту и чату, уровень manage и режим ask — что можно,
 * решают правила mcp/chat-scope.ts. Секрет возвращается один раз; после хода ключ отзывается (revokeMcpKey).
 */
export function createChatMcpKey(
  db: DatabaseSync,
  input: { project_id: number; chat_id: number },
  now: Date = new Date(),
): McpKeyCreated {
  const key = newMcpKey();
  const row = db
    .prepare(
      `INSERT INTO mcp_keys (name, key_hash, level, mode, created, project_id, chat_id)
       VALUES (?, ?, 'manage', 'ask', ?, ?, ?) RETURNING *`,
    )
    .get(`чат №${input.chat_id}`, mcpKeyHash(key), nowSecond(now), input.project_id, input.chat_id) as Row;
  return { ...toKey(row), key };
}

/** Отзыв ключа: найти его по секрету больше нельзя, запросы и решения по ним остаются. Повтор — false. */
export function revokeMcpKey(db: DatabaseSync, id: number, now: Date = new Date()): boolean {
  const res = db.prepare("UPDATE mcp_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(nowSecond(now), id);
  return Number(res.changes) > 0;
}

/** Личные ключи (без ключей ходов чата). */
export function listMcpKeys(db: DatabaseSync): McpKey[] {
  return (db.prepare("SELECT * FROM mcp_keys WHERE chat_id IS NULL ORDER BY id").all() as Row[]).map(toKey);
}

export function getMcpKey(db: DatabaseSync, id: number): McpKey | undefined {
  const row = db.prepare("SELECT * FROM mcp_keys WHERE id = ?").get(id) as Row | undefined;
  return row ? toKey(row) : undefined;
}

/** Ключ с привязкой к чату: chat = null — личный ключ. Только серверный тип: McpKeySchema не меняется. */
export interface McpKeyBinding {
  key: McpKey;
  chat: { project_id: number; chat_id: number } | null;
}

function toBinding(row: Row): McpKeyBinding {
  const chat =
    row.chat_id === null || row.chat_id === undefined
      ? null
      : { project_id: Number(row.project_id), chat_id: Number(row.chat_id) };
  return { key: toKey(row), chat };
}

/** Действующий ключ по секрету вместе с привязкой; нет такого или отозван — undefined. */
export function findMcpKeyBinding(db: DatabaseSync, key: string): McpKeyBinding | undefined {
  const row = db
    .prepare("SELECT * FROM mcp_keys WHERE key_hash = ? AND revoked_at IS NULL")
    .get(mcpKeyHash(key)) as Row | undefined;
  return row ? toBinding(row) : undefined;
}

/** Ключ по предъявленному секрету (сравнение хешей); нет такого или отозван — undefined. */
export function findMcpKey(db: DatabaseSync, key: string): McpKey | undefined {
  return findMcpKeyBinding(db, key)?.key;
}

/** Привязка ключа по id (отозванные тоже: подтверждение не зависит от того, жив ли ключ). */
export function getMcpKeyBinding(db: DatabaseSync, id: number): McpKeyBinding | undefined {
  const row = db.prepare("SELECT * FROM mcp_keys WHERE id = ?").get(id) as Row | undefined;
  return row ? toBinding(row) : undefined;
}

export function touchMcpKey(db: DatabaseSync, id: number, now: Date = new Date()): void {
  db.prepare("UPDATE mcp_keys SET last_used = ? WHERE id = ?").run(nowSecond(now), id);
}

/** Правка личного ключа; ключ хода чата так не меняется (режим ask с него не снять) — undefined. */
export function updateMcpKey(db: DatabaseSync, id: number, patch: UpdateMcpKey): McpKey | undefined {
  const cur = getMcpKey(db, id);
  if (!cur) return undefined;
  const next = { ...cur, ...patch };
  // Единственная защита ключа чата — условие chat_id IS NULL: строка ключа чата не обновляется.
  const res = db.prepare("UPDATE mcp_keys SET name = ?, level = ?, mode = ? WHERE id = ? AND chat_id IS NULL").run(next.name, next.level, next.mode, id);
  return Number(res.changes) > 0 ? getMcpKey(db, id) : undefined;
}

/** Удаление личного ключа; ключ хода чата живёт до удаления чата (его запросы — в карточке чата) — false. */
export function deleteMcpKey(db: DatabaseSync, id: number): boolean {
  return Number(db.prepare("DELETE FROM mcp_keys WHERE id = ? AND chat_id IS NULL").run(id).changes) > 0;
}

/**
 * Запрос на подтверждение. Ключ хода чата (binding.chat) — запрос пишет чат ключа; личный ключ — без чата.
 * chat — только признак «вызов из чата»: chat_id всегда берётся из строки ключа, переданный чат его не подменяет
 * (личный ключ с chat даёт chat_id NULL, ключ другого чата — свой чат)
 * (запрос личного ключа пишется прежним INSERT и на базе до колонки chat_id).
 */
export function createMcpRequest(
  db: DatabaseSync,
  input: { key: McpKey; tool: string; args: Record<string, unknown>; chat?: McpKeyBinding["chat"] },
  now: Date = new Date(),
): McpRequest {
  const pid = input.args.project_id;
  const params = [
    input.key.id,
    input.key.name,
    input.tool,
    JSON.stringify(input.args),
    typeof pid === "number" && Number.isSafeInteger(pid) ? pid : null,
    nowSecond(now),
  ];
  const row = (
    input.chat
      ? db
          .prepare(
            `INSERT INTO mcp_requests (key_id, key_name, tool, args, project_id, created, chat_id)
             VALUES (?, ?, ?, ?, ?, ?, (SELECT chat_id FROM mcp_keys WHERE id = ?)) RETURNING *`,
          )
          .get(...params, input.key.id)
      : db
          .prepare("INSERT INTO mcp_requests (key_id, key_name, tool, args, project_id, created) VALUES (?, ?, ?, ?, ?, ?) RETURNING *")
          .get(...params)
  ) as Row;
  return toRequest(row);
}

export function getMcpRequest(db: DatabaseSync, id: number): McpRequest | undefined {
  const row = db.prepare("SELECT * FROM mcp_requests WHERE id = ?").get(id) as Row | undefined;
  return row ? toRequest(row) : undefined;
}

export function listMcpRequests(db: DatabaseSync, status?: McpRequestStatus): McpRequest[] {
  const rows =
    status === undefined
      ? db.prepare("SELECT * FROM mcp_requests ORDER BY id DESC LIMIT 200").all()
      : db.prepare("SELECT * FROM mcp_requests WHERE status = ? ORDER BY id DESC LIMIT 200").all(status);
  return (rows as Row[]).map(toRequest);
}

/** Запросы ключа этого чата по порядку id (ключ другого чата — пусто). */
export function listChatRequests(db: DatabaseSync, chatId: number, keyId: number): McpRequest[] {
  const rows = db
    .prepare(
      `SELECT r.* FROM mcp_requests r JOIN mcp_keys k ON k.id = r.key_id
       WHERE k.id = ? AND k.chat_id = ? ORDER BY r.id ASC`,
    )
    .all(keyId, chatId) as Row[];
  return rows.map(toRequest);
}

/** Чат запроса (ключа хода чата); запрос личного ключа или общего токена — null. */
export function mcpRequestChat(db: DatabaseSync, id: number): { project_id: number; chat_id: number } | null {
  const row = db
    .prepare(
      `SELECT k.project_id, r.chat_id FROM mcp_requests r JOIN mcp_keys k ON k.id = r.key_id
       WHERE r.id = ? AND r.chat_id IS NOT NULL`,
    )
    .get(id) as Row | undefined;
  return row ? { project_id: Number(row.project_id), chat_id: Number(row.chat_id) } : null;
}

/**
 * Решение по запросу: только из pending (повторное решение — false, запрос не меняется).
 * Ставит статус и время до выполнения действия, чтобы два одновременных «Разрешить» не выполнили его дважды.
 */
export function decideMcpRequest(
  db: DatabaseSync,
  id: number,
  status: Exclude<McpRequestStatus, "pending">,
  now: Date = new Date(),
): boolean {
  const res = db
    .prepare("UPDATE mcp_requests SET status = ?, decided = ? WHERE id = ? AND status = 'pending'")
    .run(status, nowSecond(now), id);
  return Number(res.changes) > 0;
}

export function finishMcpRequest(db: DatabaseSync, id: number, status: "approved" | "failed", result: string): void {
  db.prepare("UPDATE mcp_requests SET status = ?, result = ? WHERE id = ?").run(status, result, id);
}
