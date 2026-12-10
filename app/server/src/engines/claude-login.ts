import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_ACCOUNT_ID, type ClaudeTokenStatus, type EngineAccountRef } from "@sheberhana/shared";
import { AccountConfigError, resolveAccountPaths } from "./accounts.ts";
import type { EngineJob } from "./types.ts";
import { nowSecond } from "../core/time.ts";
import { claudeProjectDirName } from "./sandbox-chat.ts";

/**
 * Вход claude исполнителя под строгой песочницей (SPR-62, версия 1 «Граница»): долгий токен OAuth из файла сервиса
 * `<SHEBERHANA_HOME>/claude-oauth-token` (выпускает владелец: `claude setup-token`, кладёт `sheberhana claude-token`) и своя папка
 * состояния `<SHEBERHANA_HOME>/claude-home` (CLAUDE_CONFIG_DIR) вместо связки ключей и `~/.claude` владельца — они под
 * строгим профилем закрыты целиком. Файл токена — в SECRET_FILES: агенту он как файл не читается ни в одном режиме.
 * Но сам токен передаётся процессу claude в CLAUDE_CODE_OAUTH_TOKEN и виден командам агента (`env`, `ps`) — это принятый
 * предел версии 1 (решение владельца 04.12.2026); исправление — отдельная задача (токен через прокси сервиса).
 *
 * Разбор файла секрета (обычный файл, не симлинк, права не шире 0600, не пустой) — общий с ключом claude-api
 * (`readApiKey`): readSecretFile.
 */

export const CLAUDE_TOKEN_FILE = "claude-oauth-token";
export const CLAUDE_HOME_DIR = "claude-home";
/** Предел размера файла секрета: проверяется по fstat до чтения. */
export const MAX_SECRET_BYTES = 4096;

/** Как claude входит: по подписке (движок claude) или по ключу API через прокси сервиса (claude-api). */
export type ClaudeLogin = "subscription" | "api";

export const NO_TOKEN_ERROR = "строгая песочница: нет долгого токена Claude — выполните `claude setup-token` и `sheberhana claude-token`";
export const TOKEN_REJECTED_ERROR = "долгий токен Claude не принят — выпустите новый (`claude setup-token`) и положите его командой `sheberhana claude-token`";

/** Слова причин отказа для владельца: «файл ключа», «ключ», «ключ API Anthropic». */
export interface SecretFileWords {
  /** «файл ключа» */
  file: string;
  /** «ключ» */
  item: string;
  /** Что положить в файл: «ключ API Anthropic». */
  what: string;
}

function codeOf(e: unknown): string {
  return (e as NodeJS.ErrnoException).code ?? "ошибка";
}

/**
 * Секрет из файла: обычный файл (не симлинк, не FIFO), права не шире 0600, содержимое (без пробелов по краям) не
 * пустое. Иначе — причина для владельца в словах `w`.
 */
export async function readSecretFile(file: string, w: SecretFileWords): Promise<{ value: string } | { error: string }> {
  const noFile = { error: `нет ${fileGen(w.file)} ${file} — положите туда ${w.what} и выполните chmod 600 ${file}` };
  const symlink = { error: `${file} — символическая ссылка: положите ${w.item} в обычный файл` };
  const notFile = { error: `${file} — не ${w.file}` };
  // Тип — до открытия: FIFO и устройства не открываем вовсе (open на FIFO без писателя повис бы).
  try {
    const lst = await fs.lstat(file);
    if (lst.isSymbolicLink()) return symlink;
    if (!lst.isFile()) return notFile;
  } catch (e) {
    if (codeOf(e) === "ENOENT") return noFile;
    return { error: `${w.file} ${file} не читается: ${codeOf(e)}` };
  }
  // Открываем без перехода по симлинку и без блокировки; права и содержимое — с того же дескриптора.
  let fh;
  try {
    fh = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (e) {
    if (codeOf(e) === "ENOENT") return noFile;
    if (codeOf(e) === "ELOOP") return symlink;
    return { error: `${w.file} ${file} не читается: ${codeOf(e)}` };
  }
  let value: string;
  try {
    const st = await fh.stat();
    if (!st.isFile()) return notFile;
    if (st.size > MAX_SECRET_BYTES) return { error: `${w.file} ${file} больше ${MAX_SECRET_BYTES} байт — это не ${w.item}` };
    if ((st.mode & 0o077) !== 0) return { error: `права ${fileGen(w.file)} шире 0600 — выполните chmod 600 ${file}` };
    value = (await fh.readFile("utf8")).trim();
  } catch (e) {
    return { error: `${w.file} ${file} не читается: ${codeOf(e)}` };
  } finally {
    // Ошибка закрытия не уходит наружу: run/probe должны получить причину, а не исключение.
    await fh.close().catch(() => {});
  }
  if (value === "") return { error: `${w.file} ${file} пуст — положите туда ${w.what}` };
  return { value };
}

/** «файл ключа» → «файла ключа» (родительный падеж для «права …»). */
function fileGen(file: string): string {
  return file.startsWith("файл ") ? `файла ${file.slice(5)}` : file;
}

export const TOKEN_WORDS: SecretFileWords = { file: "файл токена", item: "токен", what: "долгий токен Claude (`claude setup-token`, затем `sheberhana claude-token`)" };

export function claudeTokenFile(home: string): string {
  return path.join(path.resolve(home), CLAUDE_TOKEN_FILE);
}

/** Папка состояния claude исполнителя (CLAUDE_CONFIG_DIR) в SHEBERHANA_HOME. */
export function claudeHomeDir(home: string): string {
  return path.join(path.resolve(home), CLAUDE_HOME_DIR);
}

/** Долгий токен из `<home>/claude-oauth-token` — с теми же требованиями к файлу, что у ключа claude-api. */
export async function readClaudeToken(home: string, tokenFile: string = claudeTokenFile(home)): Promise<{ token: string } | { error: string }> {
  const r = await readSecretFile(tokenFile, TOKEN_WORDS);
  return "error" in r ? r : { token: r.value };
}

/** Годность файла токена для владельца: без самого токена; дата файла — его mtime (местное время). */
export async function claudeTokenStatus(home: string): Promise<ClaudeTokenStatus> {
  const r = await readClaudeToken(home);
  if ("error" in r) return { ok: false, reason: r.error };
  try {
    const st = await fs.stat(claudeTokenFile(home));
    return { ok: true, set_at: nowSecond(st.mtime) };
  } catch {
    return { ok: true };
  }
}

/**
 * Папка состояния и своя папка проекта в ней: `<configDir>/projects/<claudeProjectDirName(cwd)>`. Создаёт сервис до
 * запуска: в песочнице `projects` закрыт, и создать в нём папку нельзя. Возвращает путь своей папки проекта.
 */
export async function prepareClaudeHome(configDir: string, cwd: string): Promise<string> {
  const own = path.join(configDir, "projects", claudeProjectDirName(cwd));
  await fs.mkdir(own, { recursive: true, mode: 0o700 });
  return own;
}

/**
 * Окружение строгого запуска claude сверх окружения сервиса: CLAUDE_CONFIG_DIR — своя папка состояния; по подписке —
 * ещё CLAUDE_CODE_OAUTH_TOKEN из файла (`secret` — что вычищать из событий). Токена нет или файл не годен — отказ с
 * причиной: к входу из связки ключей не возвращаемся. `tokenFile` и `accountLabel` — токен аккаунта не default (accounts.ts). По ключу API файл токена не нужен и токен не передаётся.
 */
export async function strictLoginEnv(
  home: string,
  login: ClaudeLogin,
  configDir: string = claudeHomeDir(home),
  tokenFile: string = claudeTokenFile(home),
  accountLabel?: string,
): Promise<{ env: Record<string, string>; secret?: string } | { error: string }> {
  if (login === "api") return { env: { CLAUDE_CONFIG_DIR: configDir } };
  const r = await readClaudeToken(home, tokenFile);
  if ("error" in r) {
    // аккаунт не default: чужой токен и вход default не подставляются, вход сервис сам не выполняет
    if (accountLabel !== undefined) return { error: `нет входа аккаунта Claude ${accountLabel}: вход выполняет владелец вручную (docs/ENGINE_ACCOUNTS.md): ${r.error}` };
    return { error: `${NO_TOKEN_ERROR}: ${r.error}` };
  }
  return { env: { CLAUDE_CODE_OAUTH_TOKEN: r.token, CLAUDE_CONFIG_DIR: configDir }, secret: r.token };
}

/** Ответ CLI: долгий токен отклонён (`401` и `OAuth access token is invalid`). */
export function isTokenRejected(text: string): boolean {
  return /\b401\b/.test(text) && text.includes("OAuth access token is invalid");
}

/** Аккаунт Claude не default: папка состояния и файл токена именно этого аккаунта (accounts.ts). */
export interface ClaudeAccount {
  ref: EngineAccountRef;
  state: string;
  tokenFile: string;
  /** «claude/<id>» для текстов отказов. */
  label: string;
}

/**
 * Аккаунт задания: нет account_id или default — null (прежние пути). Неизвестный аккаунт — отказ запуска, не default.
 * Только движок claude по подписке: claude-api и обёртки (qwen) аккаунтов не знают.
 */
export function claudeAccountOf(job: EngineJob, home: string, applies: boolean): ClaudeAccount | null | { error: string } {
  const id = job.accountId;
  if (!applies || id === undefined || id === DEFAULT_ACCOUNT_ID) return null;
  try {
    const ref: EngineAccountRef = { engine: "claude", account_id: id };
    const p = resolveAccountPaths(home, ref, os.homedir());
    if (p.tokenFile === undefined) return { error: `аккаунт claude/${id}: нет файла токена` };
    return { ref, state: p.state, tokenFile: p.tokenFile, label: `claude/${id}` };
  } catch (e) {
    if (e instanceof AccountConfigError) return { error: e.message };
    throw e;
  }
}
