import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_ACCOUNT_ID } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { clearLimitHit, getLimitHit, setLimitHit } from "../db/quota.ts";
import type { EngineAuth } from "./plan-auth.ts";

/**
 * Проверка входа (plan-auth.ts) → отказ движка kind "auth" до всякого запуска: так выбор агента пропускает движок без
 * входа или без CLI, а задача идёт по запасной цепочке. Запись такая же, как после упавшего запуска (runner/auth-hit.ts).
 * В отказ попадают только фиксированные тексты: вывод команд и учётные данные сюда не доходят.
 */

const AUTH_HOLD_MS = 24 * 3600_000;

const AGENT = "auth-probe";

/**
 * Применить результат проверки. signedIn === false или installed === false — отказ kind auth (уже действующий отказ
 * не переписывается: его время нужно сводке; чужой отказ по лимиту тоже остаётся). null — проверка не удалась, базу
 * не трогаем. Вход есть — снять отказ kind auth, поставленный не позже проверки (позднейший — свежий отказ запуска).
 */
export function applyAuthProbe(db: DatabaseSync, engine: string, account: string, result: EngineAuth, at: Date = new Date()): void {
  const hit = getLimitHit(db, engine, account);
  const nowS = nowSecond(at);
  if (!result.installed || result.signedIn === false) {
    if (hit && hit.until > nowS) return;
    setLimitHit(db, {
      engine,
      ...(account !== DEFAULT_ACCOUNT_ID ? { account_id: account } : {}),
      text: result.installed ? `вход в подписку ${engine} не выполнен` : `CLI ${engine} не установлен`,
      time: nowS,
      until: nowSecond(new Date(at.getTime() + AUTH_HOLD_MS)),
      until_known: false,
      project_id: 0,
      task_id: null,
      run_id: null,
      agent: AGENT,
      kind: "auth",
    });
    return;
  }
  if (result.signedIn === true && hit?.kind === "auth" && hit.time <= nowS) clearLimitHit(db, engine, account);
}
