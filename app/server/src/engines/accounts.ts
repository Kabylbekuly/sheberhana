import fs from "node:fs";
import path from "node:path";
import { DEFAULT_ACCOUNT_ID, EngineAccountsConfigSchema, accountOrder } from "@sheberhana/shared";
import type { EngineAccountConfig, EngineAccountRef } from "@sheberhana/shared";

/**
 * Аккаунты движков (Claude/Codex): общий загрузчик `<SHEBERHANA_HOME>/accounts.json` (только чтение) и resolver путей.
 * Вход в аккаунт выполняет владелец вручную (docs/ENGINE_ACCOUNTS.md); сервис конфиг не пишет и не чинит.
 *
 * Раскладка: default — прежние пути (`claude-home`, `claude-oauth-token`, `~/.sheberhana/codex-home`); остальные —
 * `<home>/accounts/<engine>/<id>/state` (состояние движка), токен Claude рядом (`.../<id>/claude-oauth-token`), вход
 * Codex — `state/auth.json`.
 */

export const ACCOUNTS_FILE = "accounts.json";
export const ACCOUNTS_DIR = "accounts";
const CLAUDE_TOKEN = "claude-oauth-token";
const STATE = "state";

/** Неверный конфиг или неизвестный аккаунт: запуск отказывает, а не подменяется default. */
export class AccountConfigError extends Error {
  override readonly name = "AccountConfigError";
}

export interface AccountPaths {
  ref: EngineAccountRef;
  /** Папка состояния движка (CLAUDE_CONFIG_DIR / CODEX_HOME). */
  state: string;
  /** Файл долгого токена Claude (только engine claude). */
  tokenFile?: string;
  /** Файл входа Codex (только engine codex). */
  authFile?: string;
}

/** Нет файла — пустой список (прежние установки). Иной сбой чтения или неверное содержимое — AccountConfigError. */
export function loadAccountsConfig(home: string): EngineAccountConfig[] {
  const file = path.join(path.resolve(home), ACCOUNTS_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new AccountConfigError(`${ACCOUNTS_FILE}: не прочитать (${(e as NodeJS.ErrnoException).code ?? "ошибка"})`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new AccountConfigError(`${ACCOUNTS_FILE}: не JSON`);
  }
  const r = EngineAccountsConfigSchema.safeParse(json);
  if (!r.success) {
    // текст конфига в ошибку не кладём: только место и причина
    const i = r.error.issues[0];
    throw new AccountConfigError(`${ACCOUNTS_FILE}: неверный конфиг (${i ? `${i.path.join(".")}: ${i.message}` : "схема"})`);
  }
  return r.data;
}

/** Порядок выбора движка: default, затем включённые аккаунты конфига. */
export function engineAccountOrder(home: string, engine: string): EngineAccountRef[] {
  return accountOrder(engine, loadAccountsConfig(home));
}

function accountDir(home: string, engine: string, id: string): string {
  return path.join(path.resolve(home), ACCOUNTS_DIR, engine, id);
}

/**
 * Пути аккаунта. default — прежние (без чтения конфига). Другой id должен быть в конфиге (отключённый тоже — его
 * запущенный ход дочитывается); иначе AccountConfigError. `userHome` — домашняя папка владельца для codex default.
 */
export function resolveAccountPaths(home: string, ref: EngineAccountRef, userHome: string): AccountPaths {
  const h = path.resolve(home);
  if (ref.account_id === DEFAULT_ACCOUNT_ID) {
    if (ref.engine === "claude") return { ref, state: path.join(h, "claude-home"), tokenFile: path.join(h, CLAUDE_TOKEN) };
    if (ref.engine === "codex") {
      const state = path.join(path.resolve(userHome), ".sheberhana", "codex-home");
      return { ref, state, authFile: path.join(state, "auth.json") };
    }
    throw new AccountConfigError(`движок ${ref.engine} не поддерживает аккаунты`);
  }
  const known = loadAccountsConfig(home).some((a) => a.engine === ref.engine && a.id === ref.account_id);
  if (!known) throw new AccountConfigError(`неизвестный аккаунт ${ref.engine}/${ref.account_id}`);
  const dir = accountDir(h, ref.engine, ref.account_id);
  const state = path.join(dir, STATE);
  if (ref.engine === "claude") return { ref, state, tokenFile: path.join(dir, CLAUDE_TOKEN) };
  if (ref.engine === "codex") return { ref, state, authFile: path.join(state, "auth.json") };
  throw new AccountConfigError(`движок ${ref.engine} не поддерживает аккаунты`);
}

function subdirs(p: string): string[] {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

/**
 * Файлы секретов аккаунтов, которые закрывает песочница: конфиг, токены Claude и входы Codex — и по конфигу, и по
 * папкам на диске (битый или правленый конфиг закрытие не отключает). `own` — свой аккаунт: его вход Codex
 * (`state/auth.json`) не закрыт; токен Claude закрыт всегда.
 */
export function accountSecretFiles(home: string, own?: EngineAccountRef): string[] {
  const h = path.resolve(home);
  const keys = new Set<string>();
  const add = (engine: string, id: string) => keys.add(`${engine}\0${id}`);
  for (const engine of subdirs(path.join(h, ACCOUNTS_DIR))) for (const id of subdirs(path.join(h, ACCOUNTS_DIR, engine))) add(engine, id);
  try {
    for (const a of loadAccountsConfig(h)) add(a.engine, a.id);
  } catch {
    // конфиг битый: остаются найденные на диске папки
  }
  const out = [path.join(h, ACCOUNTS_FILE)];
  for (const k of keys) {
    const [engine, id] = k.split("\0") as [string, string];
    const dir = accountDir(h, engine, id);
    out.push(path.join(dir, CLAUDE_TOKEN));
    if (own && own.engine === engine && own.account_id === id) continue;
    out.push(path.join(dir, STATE, "auth.json"));
  }
  return out;
}
