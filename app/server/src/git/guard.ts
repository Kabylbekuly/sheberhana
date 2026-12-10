import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { getProject, listProjects } from "../db/projects.ts";
import { getSetting, setSetting } from "../db/settings.ts";
import { nowSecond } from "../core/time.ts";
import { git, type GitPreflight } from "./exec.ts";

// Сторож настройки репозитория (SPR-62-SERVER-GIT_HARDEN). Агент пишет в .git репозитория и может добавить в
// локальную настройку то, что git сервиса исполнит вне песочницы: фильтр, драйвер слияния, include, sshCommand…
// Перед созданием копии, слиянием, fetch и push опасные ключи областей local и worktree сравниваются с
// доверенным набором проекта. Набора нет — текущий запоминается (это настройка владельца).

/** Опасные ключи (git печатает раздел и имя строчными, подраздел — как есть). */
const DANGEROUS: readonly RegExp[] = [
  /^core\.(sshcommand|pager|editor|askpass|gitproxy)$/i,
  /^credential\./i,
  /^filter\./i,
  /^diff\..+\.(textconv|command)$/i,
  /^diff\.external$/i,
  /^merge\..+\.driver$/i,
  /^include\./i,
  /^includeif\./i,
  /^alias\./i,
  /^gpg\./i,
  /^uploadpack\./i,
  /^receivepack\./i,
  /^remote\..+\.(url|pushurl|uploadpack|receivepack)$/i,
  /^url\./i,
];

export function isDangerousKey(key: string): boolean {
  return DANGEROUS.some((re) => re.test(key));
}

export interface GuardEntry {
  key: string;
  /** значение для показа: секретное замаскировано */
  value: string;
  /** sha256 от ключа и полного значения — по нему сравнение */
  hash: string;
}

export interface GuardView {
  trusted: GuardEntry[] | null;
  current: GuardEntry[];
  /** опасные ключи текущей настройки, которых нет в доверенном наборе */
  added: GuardEntry[];
  /** ключи доверенного набора, которых уже нет */
  removed: GuardEntry[];
  trusted_at: string | null;
  /** доверенный набор запомнен сам при первой проверке и владельцем ещё не подтверждён — стоит посмотреть */
  trusted_auto: boolean;
  /** смена path ждёт accept владельца: пока ожидание есть, check отказывает */
  pending_accept: boolean;
}

/** Слова и префиксы, по которым значение считается секретным целиком (пароль в alias, токен в sshCommand…). */
const SECRET_WORDS = /(token|password|passwd|passphrase|secret|bearer|authorization|api[_-]?key|private[_-]?key|ghp_|gho_|ghs_|ghu_|ghr_|github_pat_|glpat-|xox[abprs]-)/i;

/** Убирает учётные данные из адресов: «//user:pass@», «//token@» → «//***@». */
function maskUserinfo(s: string): string {
  return s.replace(/\/\/[^\s/@]+@/g, "//***@");
}

/** Имя ключа тоже может нести адрес с паролем (credential.<url>.helper, url.<url>.insteadof). */
export function maskKey(key: string): string {
  return maskUserinfo(key);
}

/** Маскирует секретное: credential.* целиком, ключи и значения со словами секрета, учётные данные в адресе. */
export function maskValue(key: string, value: string): string {
  // helper тоже: «!f() { echo password=…; }» несёт пароль в самой настройке
  if (/^credential\./i.test(key)) return "***";
  if (SECRET_WORDS.test(key) || SECRET_WORDS.test(value)) return "***";
  return maskUserinfo(value);
}

/** Хеш с солью сервиса: по хешу из базы или ответа GET короткий секрет не подобрать. */
const hashOf = (salt: string, key: string, value: string): string =>
  createHmac("sha256", salt).update(key + "\0" + value).digest("hex");

const SALT_KEY = "git_guard_salt";

function saltOf(db: DatabaseSync): string {
  const have = getSetting(db, SALT_KEY);
  if (have) return have;
  const salt = randomBytes(32).toString("hex");
  setSetting(db, SALT_KEY, salt);
  return salt;
}

/** Разбор `git config --list --show-scope -z`: «область\0ключ\nзначение\0» (без значения — «ключ\0»). */
export function parseScopedConfig(out: string): { scope: string; key: string; value: string }[] {
  const parts = out.split("\0");
  const res: { scope: string; key: string; value: string }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i]!;
    const entry = parts[i + 1]!;
    if (scope === "" && entry === "") break;
    const nl = entry.indexOf("\n");
    res.push({ scope, key: nl < 0 ? entry : entry.slice(0, nl), value: nl < 0 ? "" : entry.slice(nl + 1) });
  }
  return res;
}

/** Опасные ключи областей local и worktree настройки репозитория в dir. */
export async function dangerousConfig(dir: string, salt: string): Promise<GuardEntry[]> {
  const r = await git(dir, ["config", "--list", "--show-scope", "-z"], { timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(`настройку репозитория прочитать не удалось: ${r.stderr.trim() || "код " + r.code}`);
  const seen = new Set<string>();
  const out: GuardEntry[] = [];
  for (const e of parseScopedConfig(r.stdout)) {
    // global, system и command (наши -c) — настройка владельца и сервиса, агент в неё не пишет
    if ((e.scope !== "local" && e.scope !== "worktree") || !isDangerousKey(e.key)) continue;
    const hash = hashOf(salt, e.key, e.value);
    if (seen.has(hash)) continue;
    seen.add(hash);
    out.push({ key: maskKey(e.key), value: maskValue(e.key, e.value), hash });
  }
  return out;
}

export const guardKey = (pid: number): string => `git_guard:${pid}`;

interface Stored {
  entries: GuardEntry[];
  at: string;
  /** запомнен сам при первой проверке, без accept */
  auto?: boolean;
  /** счётчик смен path: accept подтверждает только ту смену, которую владелец видел */
  gen?: number;
  /** смена path ждёт accept: путь и поколение смены */
  pending?: { path: string; gen: number; at: string };
}

function readTrusted(db: DatabaseSync, pid: number): Stored | null {
  const raw = getSetting(db, guardKey(pid));
  if (raw === undefined) return null;
  try {
    const v = JSON.parse(raw) as Stored;
    if (Array.isArray(v.entries)) return v;
  } catch {
    /* порченая запись — пустой доверенный набор (отказ до accept), а не «набора нет»: тот запомнил бы что угодно */
  }
  return { entries: [], at: "" };
}

function writeTrusted(db: DatabaseSync, pid: number, entries: GuardEntry[], auto: boolean): Stored {
  const gen = readTrusted(db, pid)?.gen;
  const v: Stored = { entries, at: nowSecond(), ...(auto ? { auto } : {}), ...(gen === undefined ? {} : { gen }) };
  setSetting(db, guardKey(pid), JSON.stringify(v));
  return v;
}

/**
 * Сброс доверия при смене path проекта: прежний набор не доверенный, пока владелец не сделает accept.
 * Синхронно, без git — вызывать в одной транзакции с сохранением path. Записи нет — создаётся с пустым набором
 * и ожиданием (иначе первая проверка запомнила бы набор новой папки сама).
 */
export function resetGitTrust(db: DatabaseSync, pid: number, newPath: string): void {
  const gen = (readTrusted(db, pid)?.gen ?? 0) + 1;
  const v: Stored = { entries: [], at: "", gen, pending: { path: newPath, gen, at: nowSecond() } };
  setSetting(db, guardKey(pid), JSON.stringify(v));
}

function diff(trusted: GuardEntry[], current: GuardEntry[]): { added: GuardEntry[]; removed: GuardEntry[] } {
  const t = new Set(trusted.map((e) => e.hash));
  const c = new Set(current.map((e) => e.hash));
  return { added: current.filter((e) => !t.has(e.hash)), removed: trusted.filter((e) => !c.has(e.hash)) };
}

/** Текст отказа по новым ключам. */
export function refusalText(pid: number, added: GuardEntry[]): string {
  const [first, ...more] = added;
  if (!first) return "";
  const tail = more.length > 0 ? ` (и ещё ${more.length}: ${more.map((e) => e.key).join(", ")})` : "";
  return `в настройке репозитория появилось ${first.key} = ${first.value}${tail} — его мог подложить агент. ` +
    `Не ваше — удалите (${first.key.includes("//***@") ? "`git config --edit`: учётные данные в имени ключа скрыты" : `\`git config --unset ${first.key}\``}); ваше — подтвердите в настройках проекта («Репозиторий» → «Сторож git») или ` +
    `\`POST /api/projects/${pid}/git-guard/accept\``;
}

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** Проект по папке; не проект сервиса (резервная копия, чужая папка) — undefined. */
function projectIdOf(db: DatabaseSync, repo: string): number | undefined {
  const want = real(repo);
  return listProjects(db).find((p) => p.path === repo || real(p.path) === want)?.id;
}

export function createGitGuard(db: DatabaseSync) {
  const salt = saltOf(db);

  /**
   * Проверка перед операцией: null — можно, иначе текст отказа (исключений не бросает).
   * Первая проверка проекта запоминает набор папки проекта (по заданию — это настройка владельца) с пометкой auto:
   * GET показывает её как trusted_auto, пока владелец не подтвердит набор через accept.
   */
  const check: GitPreflight = async (repo, dir) => {
    try {
      const pid = projectIdOf(db, repo);
      if (pid === undefined) return null;
      if (readTrusted(db, pid) === null) {
        // набор — всегда по папке проекта: у копии может быть своя worktree-настройка, её сверяем как обычно ниже
        writeTrusted(db, pid, await dangerousConfig(repo, salt), true);
      }
      const trusted = readTrusted(db, pid) ?? { entries: [], at: "" };
      if (trusted.pending) {
        return `путь проекта сменился — настройку git новой папки нужно подтвердить: в настройках проекта («Репозиторий» → «Сторож git») или \`POST /api/projects/${pid}/git-guard/accept\``;
      }
      const { added } = diff(trusted.entries, await dangerousConfig(dir, salt));
      return added.length > 0 ? refusalText(pid, added) : null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  };

  async function view(pid: number, repo: string): Promise<GuardView> {
    const current = await dangerousConfig(repo, salt);
    const trusted = readTrusted(db, pid);
    const d = diff(trusted?.entries ?? [], current);
    return {
      trusted: trusted?.entries ?? null,
      current,
      added: trusted ? d.added : [],
      removed: trusted ? d.removed : [],
      trusted_at: trusted?.at || null,
      trusted_auto: trusted?.auto === true,
      pending_accept: trusted?.pending !== undefined,
    };
  }

  async function accept(pid: number, repo: string): Promise<GuardView> {
    const gen = readTrusted(db, pid)?.gen;
    const entries = await dangerousConfig(repo, salt);
    // после чтения git путь или поколение могли смениться: старый accept не подтверждает более новую смену
    const now = getProject(db, pid);
    const after = readTrusted(db, pid);
    if (!now || now.path !== repo || after?.gen !== gen) {
      throw new Error("путь проекта сменился во время подтверждения — откройте настройку заново и подтвердите ещё раз");
    }
    writeTrusted(db, pid, entries, false);
    return view(pid, repo);
  }

  return { check, view, accept };
}
export type GitGuard = ReturnType<typeof createGitGuard>;
