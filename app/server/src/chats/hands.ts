import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { nowSecond } from "../core/time.ts";
import { createChatMcpKey, revokeMcpKey } from "../db/mcp-keys.ts";

// Руки хода чата на доске (SPR-59-SERVER-CHAT_HANDS): ключ MCP своего чата на один ход и конфигурация MCP для
// движка. Что ключу можно (только свой проект, дорогое — запросом владельцу), решает сервис (mcp/http.ts,
// mcp/chat-scope.ts), а не задание модели. После хода ключ отзывается.
//
// Секрет на диск не пишется: папка хода открыта модели на чтение (Read), поэтому конфигурация с ключом идёт
// JSON-текстом прямо в аргумент `--mcp-config` (claude принимает файл или строку). Аргументы процесса модели
// без Bash не видны, но их видят ps и другие процессы того же пользователя: ключ действует только в своём
// проекте и чате и только до конца хода — это принятый остаток риска. Ключ, который не удалось отозвать, остаётся в списке и отзывается повтором; ключи,
// пережившие сбой сервиса (finally не выполнился), отзывает revokeStaleChatKeys при старте и перед ходом.

/** Файл конфигурации MCP в папке хода прошлой версии: остаток с ключом удаляется при открытии рук. */
export const CHAT_MCP_FILE = "mcp.json";
/** Имя MCP-сервера в конфигурации: инструменты модели — mcp__sheberhana__<имя>. */
export const CHAT_MCP_SERVER = "sheberhana";

export interface ChatHandsInput {
  project_id: number;
  chat_id: number;
  /** Папка хода (chat-<id>): из неё удаляется mcp.json прошлой версии, если он остался. */
  dir: string;
  /** Адрес MCP сервиса: http://127.0.0.1:<порт>/mcp. */
  url: string;
}

export interface ChatHands {
  /** Конфигурация MCP JSON-текстом для `--mcp-config` (EngineJob.mcpConfig); на диск не пишется. */
  config: string;
  /** id ключа хода в mcp_keys. */
  keyId: number;
  /** Отозвать ключ. Повтор безопасен; не бросает: не отозванный ключ остаётся в списке на повтор. */
  close(): void;
}

/** Ключи ходов, идущих сейчас в этом процессе (по базе): их чистка не трогает. */
const live = new WeakMap<DatabaseSync, Set<number>>();
/** Ключи, которые не удалось отозвать (база была недоступна): отзываются повтором. */
const unrevoked = new WeakMap<DatabaseSync, Set<number>>();

function setOf(map: WeakMap<DatabaseSync, Set<number>>, db: DatabaseSync): Set<number> {
  let s = map.get(db);
  if (!s) map.set(db, (s = new Set()));
  return s;
}

/** Не отозванные ключи этой базы (повтор отзыва ещё не удался). */
export function unrevokedChatKeys(db: DatabaseSync): number[] {
  return [...(unrevoked.get(db) ?? [])];
}

/** Отзыв с отметкой: удалось — ключ снят со списка неотозванных; база бросила — ключ в списке, false. */
function tryRevoke(db: DatabaseSync, id: number): boolean {
  try {
    revokeMcpKey(db, id);
    unrevoked.get(db)?.delete(id);
    return true;
  } catch {
    setOf(unrevoked, db).add(id);
    return false;
  }
}

/**
 * Отзывает ключи ходов чата, которые остались действующими без идущего хода: сбой или kill сервиса посреди хода
 * (finally не выполнился) и ключи, чей отзыв не удался. Ключи идущих ходов этого процесса не трогает. Число отозванных.
 */
export function revokeStaleChatKeys(db: DatabaseSync, now: Date = new Date()): number {
  const keep = live.get(db) ?? new Set<number>();
  const ids = (db.prepare("SELECT id FROM mcp_keys WHERE chat_id IS NOT NULL AND revoked_at IS NULL").all() as Array<{ id: number }>)
    .map((r) => Number(r.id))
    .filter((id) => !keep.has(id));
  const stmt = db.prepare("UPDATE mcp_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL");
  let n = 0;
  for (const id of ids) n += Number(stmt.run(nowSecond(now), id).changes);
  const left = unrevoked.get(db);
  if (left) for (const id of ids) left.delete(id);
  return n;
}

/** Текст конфигурации claude `--mcp-config`: один HTTP-сервер с ключом чата в заголовке. */
export function chatMcpConfig(url: string, key: string): string {
  return JSON.stringify({ mcpServers: { [CHAT_MCP_SERVER]: { type: "http", url, headers: { Authorization: `Bearer ${key}` } } } });
}

/** Ключ чата на ход и конфигурация MCP; при сбое подготовки ключ сразу отзывается. */
export async function openChatHands(db: DatabaseSync, input: ChatHandsInput): Promise<ChatHands> {
  // ключи, пережившие сбой, и ключи с неудавшимся отзывом — до выдачи нового
  try {
    revokeStaleChatKeys(db);
  } catch {
    /* база недоступна — createChatMcpKey ниже бросит сам */
  }
  const key = createChatMcpKey(db, { project_id: input.project_id, chat_id: input.chat_id });
  const running = setOf(live, db);
  running.add(key.id);
  let closed = false;
  const close = () => {
    if (closed) return;
    // ход кончился: ключ больше не «идущий» — не отозванный сейчас отзовёт повтор close или revokeStaleChatKeys
    running.delete(key.id);
    closed = tryRevoke(db, key.id);
  };
  try {
    // остаток прежней версии рук: mcp.json с ключом в папке, которую модель читает
    await fs.promises.rm(path.join(input.dir, CHAT_MCP_FILE), { force: true });
  } catch (e) {
    close();
    throw e;
  }
  return { config: chatMcpConfig(input.url, key.key), keyId: key.id, close };
}
