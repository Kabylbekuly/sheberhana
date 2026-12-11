import type { DatabaseSync } from "node:sqlite";
import { cliStatus } from "../engines/cli-versions.ts";

// Перед запуском движка: подходит ли установленный CLI модели. Версия берётся из кэша cli-versions.ts;
// нераспознанная версия, неустановленный движок, пустой кэш и модель без требований — запуск идёт как раньше.

/** Текст причины, почему CLI движка не подходит модели; null — запуск разрешён. */
export function cliGate(db: DatabaseSync, engine: string, model: string | undefined): string | null {
  if (!model) return null;
  const s = cliStatus(db, engine);
  if (!s || !s.models.includes(model)) return null;
  const upd = s.update_command ? ` Обновить: ${s.update_command}` : "";
  return `CLI ${engine} ${s.installed} старее ${s.required}, нужной для модели ${model}.${upd}`;
}
