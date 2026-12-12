import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SANDBOX_MODE, type SandboxMode } from "@sheberhana/shared";
import { CLAUDE_HOME_DIR } from "./claude-login.ts";
import { claudeProjectDirName, pathForms, within } from "./sandbox-chat.ts";
import { ancestorDirs, LAUNCH_SERVICES, LAUNCHD_EXECS, sbplString } from "./sandbox.ts";

/**
 * Строгий профиль песочницы (SPR-62, версия 1 «Граница»): запись запрещена везде, кроме списка (рабочая копия,
 * общий .git без config и hooks, временные папки, устройства, кэши менеджеров пакетов, своя папка состояния claude
 * `<SHEBERHANA_HOME>/claude-home`, свои папки запуска); чтение закрыто для ключей владельца (ssh, gh, gpg, облака), связки
 * ключей, состояния Claude Code владельца (`~/.claude`, `~/.claude.json*`), входа других движков, профилей и кук
 * браузеров, базы доски и её служебных папок в SHEBERHANA_HOME. Прежние запреты (секреты, перенос папок над ними, launchd)
 * — те же, что в sandboxProfile.
 *
 * Включается настройкой `sandbox_mode = strict` (по умолчанию legacy): режим читается при каждом запуске агента и
 * проверки (currentSandboxMode), перезапуск сервиса не нужен. Строгий профиль получают движок claude (и claude-api —
 * он запускает тот же адаптер) и проверка runCheck. Antigravity остаётся на прежнем профиле: его CLI пишет своё
 * состояние в места, которые не разобраны и не проверены пробой (`~/.gemini`, `~/Library/Application Support`), — ход
 * чата тоже на прежнем профиле чата в обоих режимах. Codex в sandbox-exec не оборачивается вовсе.
 *
 * Проверить профиль под настоящим Seatbelt изнутри исполнителя нельзя (вложенный sandbox-exec не применяется) —
 * включение только после живой пробы владельцем: `node app/scripts/sandbox-probe.ts` (`--engine` — и запуск claude).
 *
 * Вход claude исполнителя под строгим профилем — долгий токен из `<SHEBERHANA_HOME>/claude-oauth-token` (claude-login.ts):
 * связка ключей закрыта целиком, и вход владельца не трогается. Без годного файла токена строгий запуск claude
 * отказывает, а `PUT /api/sandbox-mode` со strict — 409.
 */

// ---------- режим ----------

/** Источники режима стеком: действует последний подключённый; без источников — режим по умолчанию (legacy). */
const sources: Array<() => SandboxMode> = [];

/**
 * Откуда брать режим: функция читается при каждом запуске. Подключает маршрут /api/sandbox-mode (настройка
 * `sandbox_mode` из базы сервиса). Возвращает снятие: убирает именно этот источник, действует предыдущий.
 */
export function setSandboxModeSource(fn: () => SandboxMode): () => void {
  sources.push(fn);
  return () => {
    const i = sources.lastIndexOf(fn);
    if (i >= 0) sources.splice(i, 1);
  };
}

/** Режим песочницы не прочитан: запуск отказывает, а не идёт на прежнем (слабом) профиле. */
export class SandboxModeError extends Error {}

/**
 * Текущий режим. Источника нет — legacy (по умолчанию). Сбой чтения (база закрыта, неверное значение в базе) —
 * запись в журнал и SandboxModeError: владелец мог включить strict, и тихий откат к legacy открыл бы ключи и базу.
 * Вызывающие (claude.ts, check.ts) зовут его внутри своего try — запуск получает отказ с этим текстом.
 */
export function currentSandboxMode(log: (m: string) => void = (m) => console.error(m)): SandboxMode {
  const fn = sources.at(-1);
  if (!fn) return DEFAULT_SANDBOX_MODE;
  let mode: unknown;
  try {
    mode = fn();
  } catch (e) {
    const msg = `[sheberhana] отказ запуска: режим песочницы (sandbox_mode) не прочитан — ${e instanceof Error ? e.message : String(e)}`;
    log(msg);
    throw new SandboxModeError(msg);
  }
  if (mode === "strict" || mode === "legacy") return mode;
  const msg = `[sheberhana] отказ запуска: неверный режим песочницы ${JSON.stringify(mode)}`;
  log(msg);
  throw new SandboxModeError(msg);
}

// ---------- правила ----------

/** Что знает о запуске сервис: рабочая папка и (у агента) файл задачи, папка плана, выгрузка базы знаний. */
export interface StrictRun {
  cwd: string;
  taskFile?: string | null;
  taskId?: string | null;
  /** Папка плана lead: чтение и запись. */
  outDir?: string;
  /** Выгрузка базы знаний: только чтение. */
  kbDir?: string;
  /**
   * Папка состояния claude (CLAUDE_CONFIG_DIR, `<SHEBERHANA_HOME>/claude-home`): чтение и запись, кроме чужих папок
   * проектов — открыта только `projects/<claudeProjectDirName(cwd)>`. Проверке (runCheck) не задаётся.
   */
  claudeHome?: string;
}

/** Правила строгого профиля в порядке профиля; `*Lit` — literal, остальные — subpath. Все пути абсолютные. */
export interface StrictRules {
  write: string[];
  writeLit: string[];
  denyRead: string[];
  denyReadLit: string[];
  own: string[];
  ownLit: string[];
  ownRead: string[];
  /** Папка состояния claude: чтение и запись (subpath). */
  claudeHome: string[];
  /** Её `projects` — закрыт (subpath), кроме своей папки проекта; сама папка `projects` — только метаданные (literal). */
  claudeProjects: string[];
  /** Своя папка проекта в `projects` — открыта обратно (subpath). */
  claudeOwnProject: string[];
  /** В папке состояния claude закрыта запись: hooks, commands, agents, skills, plugins (subpath). */
  claudeNoWrite: string[];
  /** … и settings.json, settings.local.json (literal): настройки и расширения Claude Code, которые исполнились бы позже. */
  claudeNoWriteLit: string[];
  noWrite: string[];
  noWriteLit: string[];
  /** Папки, которые нельзя переименовать или удалить (literal, file-write-unlink): над закрытым в .git. */
  noMove: string[];
}

/** В папке состояния claude запись закрыта: хуки и расширения Claude Code (папки) и настройки (файлы). Чтение открыто. */
export const CLAUDE_HOME_NO_WRITE = ["hooks", "commands", "agents", "skills", "plugins"] as const;
export const CLAUDE_HOME_NO_WRITE_FILES = ["settings.json", "settings.local.json"] as const;

/**
 * Папки ключей владельца в домашней папке: закрыты для чтения и записи (subpath). Сверх ключей — связка ключей входа
 * (`Library/Keychains`) и состояние Claude Code владельца (`~/.claude`: сессии, память, снимки оболочки, настройки):
 * claude исполнителя входит по долгому токену и пишет своё состояние в `<SHEBERHANA_HOME>/claude-home` (claude-login.ts).
 */
export const STRICT_HOME_DENY = [
  ".ssh", ".config/gh", ".config/gcloud", ".gnupg", ".aws", ".docker", ".kube", ".gemini", ".codex",
  "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox", "Library/Safari",
  "Library/Containers/com.apple.Safari", "Library/Cookies", "Library/Keychains", ".claude",
] as const;
/**
 * Файлы ключей в домашней папке (literal): вход сайтов, токены npm и PyPI, пароли git, настройки Claude Code владельца
 * (`~/.claude.json` с mcpServers, его копия и блокировка).
 */
export const STRICT_HOME_DENY_FILES = [
  ".netrc", ".npmrc", ".git-credentials", ".config/git/credentials", ".pypirc", ".claude.json", ".claude.json.backup",
  ".claude.json.lock",
] as const;
/** Папки SHEBERHANA_HOME, закрытые целиком: копии базы, логи запусков, чаты, планы, копии вне машины, состояния и токены аккаунтов (свой `claudeHome` открывается обратно). */
export const STRICT_SHEBERHANA_DENY = ["backups", "logs", "chats", "plans", "offsite", "accounts"] as const;
/** Файлы SHEBERHANA_HOME: база доски с журналом WAL и лог сервиса; сверх них — всё, что начинается с этих имён. */
export const STRICT_SHEBERHANA_DENY_FILES = ["sheberhana.db", "sheberhana.db-wal", "sheberhana.db-shm", "sheberhana.db-journal", "server.log"] as const;

/**
 * Запись: `/private/tmp` и своя временная папка процесса (`os.tmpdir()`, …/T), но не весь `/private/var/folders` (там
 * временные файлы и кэши всех приложений); кэши менеджеров пакетов (npm, corepack, playwright и т. п.).
 */
export const STRICT_TMP = ["/private/tmp"] as const;
export const STRICT_HOME_CACHES = [".npm", ".cache", "Library/Caches"] as const;
/** Устройства: literal и папка дескрипторов. */
export const STRICT_DEV_FILES = ["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/dev/tty", "/dev/dtracehelper", "/dev/stdout", "/dev/stderr"] as const;
export const STRICT_DEV_DIRS = ["/dev/fd"] as const;

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Папки git рабочей папки: `.git` — папка (основная копия) или файл `gitdir:` рабочей копии (`git worktree`).
 * У рабочей копии папка из `gitdir:` принимается, только если её файл `gitdir` указывает обратно на этот `.git`, общая
 * (`commondir`) — настоящий репозиторий с HEAD и objects, а сама папка лежит прямо в `<общая>/worktrees/`: `.git`
 * лежит в рабочей копии, агент мог его подменить, а `commondir` (до запрета записи) переписать на чужой репозиторий,
 * чтобы следующий запуск открыл его на запись. Чужой репозиторий не годится: в его `worktrees/` наша папка не лежит.
 * Не прошло — null: запись в git закрыта (git commit не работает).
 * Предков cwd не смотрим: репозиторий выше рабочей папки (например, домашняя папка под git) открывать нельзя.
 */
export function gitDirs(cwd: string): { gitDir: string; common: string } | null {
  const dotgit = path.join(path.resolve(cwd), ".git");
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dotgit);
  } catch {
    return null;
  }
  if (st.isDirectory()) return { gitDir: dotgit, common: dotgit };
  if (!st.isFile()) return null;
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotgit, "utf8"));
    if (!m) return null;
    const gitDir = path.resolve(path.dirname(dotgit), m[1] as string);
    const back = fs.readFileSync(path.join(gitDir, "gitdir"), "utf8").trim();
    if (fs.realpathSync(path.resolve(gitDir, back)) !== fs.realpathSync(dotgit)) return null;
    const common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim());
    if (!fs.statSync(path.join(common, "HEAD")).isFile() || !isDir(path.join(common, "objects"))) return null;
    if (path.dirname(fs.realpathSync(gitDir)) !== path.join(fs.realpathSync(common), "worktrees")) return null;
    return { gitDir, common };
  } catch {
    return null;
  }
}

const forms = (ps: readonly string[]) => [...new Set(ps.flatMap((p) => pathForms(p)))];

/** Файлы SHEBERHANA_HOME с именами на sheberhana.db и server.log, что уже есть (копии, ротация лога), — тоже закрыты. */
function sheberhanaHomeFiles(home: string): string[] {
  const out = STRICT_SHEBERHANA_DENY_FILES.map((f) => path.join(home, f));
  try {
    for (const f of fs.readdirSync(home)) if (f.startsWith("sheberhana.db") || f.startsWith("server.log")) out.push(path.join(home, f));
  } catch {
    // папки нет — хватит имён по списку
  }
  return out;
}

/**
 * Правила строгого профиля для запуска. Свои папки запуска (выгрузка kb-out задачи, папка плана, файл задачи) открыты
 * обратно, если не содержат закрытых путей: папка плана, равная SHEBERHANA_HOME, базу не откроет.
 */
export function strictRules(home: string, userHome: string, run: StrictRun): StrictRules {
  const h = (rel: readonly string[]) => rel.map((r) => path.join(path.resolve(userHome), r));
  const q = (rel: readonly string[]) => rel.map((r) => path.join(path.resolve(home), r));
  const git = gitDirs(run.cwd);
  const write = forms([run.cwd, ...STRICT_TMP, os.tmpdir(), ...h(STRICT_HOME_CACHES), ...STRICT_DEV_DIRS, ...(git ? [git.common, git.gitDir] : [])]);
  const writeLit = forms([...STRICT_DEV_FILES]);
  // у запуска claude под другим аккаунтом (своя папка состояния) папка состояния аккаунта по умолчанию закрыта:
  // иначе аккаунт B читал бы сессии и состояние аккаунта по умолчанию. Проверке (без claudeHome) профиль не меняется.
  const defaultClaudeHome = path.join(path.resolve(home), CLAUDE_HOME_DIR);
  const otherAccount = run.claudeHome !== undefined && path.resolve(run.claudeHome) !== defaultClaudeHome;
  const denyRead = forms([...h(STRICT_HOME_DENY), ...q(STRICT_SHEBERHANA_DENY), ...(otherAccount ? [defaultClaudeHome] : [])]);
  const denyReadLit = forms([...h(STRICT_HOME_DENY_FILES), ...sheberhanaHomeFiles(path.resolve(home))]);
  const closed = [...denyRead, ...denyReadLit, ...forms([home])];
  const safe = (ps: string[]) => ps.filter((p) => !closed.some((c) => within(c, p)));
  const ownDirs: string[] = [];
  if (run.outDir) ownDirs.push(run.outDir);
  if (run.taskFile && run.taskId) ownDirs.push(path.join(path.dirname(run.taskFile), "kb-out", run.taskId));
  // папка состояния claude лежит в SHEBERHANA_HOME: открывается после запретов базы; та, что содержит закрытое (сама
  // SHEBERHANA_HOME или выше), — не открывается
  // внутри accounts/ открывается только `<engine>/<id>/state` одного аккаунта: папка выше открыла бы чужие состояния
  const accountsDir = path.join(path.resolve(home), "accounts");
  const accountState = (p: string) => {
    if (!within(p, accountsDir)) return true;
    const rel = path.relative(accountsDir, p).split(path.sep);
    return rel.length === 3 && rel[2] === "state";
  };
  const claudeHome = run.claudeHome !== undefined && accountState(path.resolve(run.claudeHome)) ? safe(forms([run.claudeHome])) : [];
  const claudeProjects = claudeHome.length > 0 ? forms([path.join(run.claudeHome as string, "projects")]) : [];
  const claudeOwnProject = claudeHome.length > 0 ? forms([path.join(run.claudeHome as string, "projects", claudeProjectDirName(run.cwd))]) : [];
  const claudeAt = (names: readonly string[]) => (claudeHome.length > 0 ? forms(names.map((n) => path.join(run.claudeHome as string, n))) : []);
  const claudeNoWrite = claudeAt(CLAUDE_HOME_NO_WRITE);
  const claudeNoWriteLit = claudeAt(CLAUDE_HOME_NO_WRITE_FILES);
  const noWrite = forms(git ? [path.join(git.common, "hooks"), path.join(git.common, "info")] : []);
  // config, hooks и info репозитория, файл .git в корне рабочей копии; у рабочей копии — её gitdir и commondir (по ним gitDirs выбирает папки следующего запуска)
  const gitLit = !git
    ? []
    : [
        path.join(git.common, "config"), path.join(git.common, "config.worktree"),
        ...(git.gitDir === git.common ? [] : [path.join(git.gitDir, "config.worktree"), path.join(git.gitDir, "gitdir"), path.join(git.gitDir, "commondir"), path.join(path.resolve(run.cwd), ".git")]),
      ];
  const noWriteLit = forms(gitLit);
  // перенос папок над закрытым в .git (подмена готовой папкой с hooks) — закрыт
  const noMove = forms(git ? [git.common, git.gitDir, path.join(git.common, "worktrees")] : []);
  return {
    write,
    writeLit,
    denyRead,
    denyReadLit,
    own: safe(forms(ownDirs)),
    ownLit: safe(forms(run.taskFile ? [run.taskFile] : [])),
    ownRead: safe(forms(run.kbDir ? [run.kbDir] : [])),
    claudeHome,
    claudeProjects,
    claudeOwnProject,
    claudeNoWrite,
    claudeNoWriteLit,
    noWrite,
    noWriteLit,
    noMove,
  };
}

/**
 * Текст строгого профиля. Побеждает последнее подходящее правило, поэтому порядок такой: запись закрыта везде →
 * открыта по списку → чтение и запись ключей, связки ключей, `~/.claude*` и базы закрыты → свои папки запуска открыты
 * обратно → папка состояния claude (в SHEBERHANA_HOME) открыта, её `projects` закрыт (сама папка — только метаданные), своя
 * папка проекта открыта → `.git/config`, `.git/hooks`, gitdir/commondir рабочей копии закрыты на запись → секреты
 * (`secrets` — deniedPaths, среди них файл долгого токена) закрыты → перенос и удаление папок над секретами и .git
 * закрыты → запуск через launchd закрыт. Все пути — через sbplString.
 */
export function strictProfile(secrets: string[], r: StrictRules): string {
  const lit = (ps: readonly string[]) => ps.map((p) => `(literal ${sbplString(p)})`);
  const sub = (ps: readonly string[]) => ps.map((p) => `(subpath ${sbplString(p)})`);
  const rule = (verb: string, ops: string, filters: string[]) => (filters.length === 0 ? "" : `(${verb} ${ops} ${filters.join(" ")})\n`);
  const names = LAUNCH_SERVICES.map((s) => `(global-name ${sbplString(s)})`).join(" ");
  return (
    "(version 1)\n(allow default)\n(deny file-write*)\n" +
    rule("allow", "file-write*", [...sub(r.write), ...lit(r.writeLit)]) +
    rule("deny", "file-read* file-write*", [...sub(r.denyRead), ...lit(r.denyReadLit)]) +
    rule("allow", "file-read* file-write*", [...sub(r.own), ...lit(r.ownLit)]) +
    rule("allow", "file-read*", sub(r.ownRead)) +
    rule("allow", "file-read* file-write*", sub(r.claudeHome)) +
    rule("deny", "file-read* file-write*", sub(r.claudeProjects)) +
    rule("allow", "file-read-metadata", lit(r.claudeProjects)) +
    rule("allow", "file-read* file-write*", sub(r.claudeOwnProject)) +
    rule("deny", "file-write*", [...sub(r.claudeNoWrite), ...lit(r.claudeNoWriteLit)]) +
    rule("deny", "file-write*", [...sub(r.noWrite), ...lit(r.noWriteLit)]) +
    rule("deny", "file-read* file-write*", lit(secrets)) +
    rule("deny", "file-write-unlink", lit([...new Set([...ancestorDirs(secrets), ...r.noMove])])) +
    `(deny process-exec ${lit(LAUNCHD_EXECS).join(" ")})\n(deny mach-lookup ${names})\n`
  );
}
