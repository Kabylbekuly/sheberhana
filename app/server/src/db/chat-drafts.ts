import type { DatabaseSync } from "node:sqlite";
import { CHAT_DEFAULT_TITLE } from "@sheberhana/shared";
import type { Chat } from "@sheberhana/shared";
import { getChat } from "./chats.ts";

// Пустой чат — черновик после «Новый чат»: название по умолчанию и ни одного сообщения владельца.
// В меню его нет, пока владелец не напишет; повторное «Новый чат» открывает его же, а не плодит новые.

const BLANK = `c.title = ? AND NOT EXISTS (SELECT 1 FROM chat_messages m WHERE m.chat_id = c.id AND m.author = 'owner')`;

/** id пустых чатов проекта (и активных, и архивных). */
export function blankChatIds(db: DatabaseSync, projectId: number): Set<number> {
  const rows = db.prepare(`SELECT c.id FROM chats c WHERE c.project_id = ? AND ${BLANK}`).all(projectId, CHAT_DEFAULT_TITLE);
  return new Set(rows.map((r) => Number(r.id)));
}

/** Последний пустой активный чат проекта; нет такого — undefined. */
export function findBlankChat(db: DatabaseSync, projectId: number): Chat | undefined {
  const row = db
    .prepare(`SELECT c.id FROM chats c WHERE c.project_id = ? AND c.archived_at IS NULL AND ${BLANK} ORDER BY c.id DESC LIMIT 1`)
    .get(projectId, CHAT_DEFAULT_TITLE);
  return row ? getChat(db, projectId, Number(row.id)) : undefined;
}
