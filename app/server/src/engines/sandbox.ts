import cp from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineAccountRef } from "@sheberhana/shared";
import { accountSecretFiles } from "./accounts.ts";
import { type ChatRules, chatSandboxRules } from "./sandbox-chat.ts";
import { type StrictRun, strictProfile, strictRules } from "./sandbox-strict.ts";
import type { ChatIsolation } from "./types.ts";

export { type ChatRules, chatSandboxRules, claudeProjectDirName, pathForms, within } from "./sandbox-chat.ts";

/**
 * Песочница процесса агента (macOS Seatbelt): `/usr/bin/sandbox-exec -p <профиль> <bin> <args>`.
 *
 * Песочница есть только на macOS: на других ОС sandbox-exec нет, и агент без неё не запускается (см. sandboxed).
 *
 * Граница защиты: Seatbelt закрывает прямое чтение и запись секретов агентом и его потомками. Процесс, запущенный
 * через launchd (копией `launchctl`/`open`/`osascript` или своей программой), профиль не наследует и секреты
 * читает — это принятое известное ограничение; полная изоляция (агенты под отдельным пользователем macOS) —
 * отдельная задача.
 *
 * Профиль — всё разрешено, кроме чтения и записи файлов секретов сервиса в SHEBERHANA_HOME (SECRET_FILES). Папку целиком не
 * запрещаем: агенты читают sheberhana.db. Запрет по пути обходится переименованием папки (`mv ~/.sheberhana x`, затем
 * `cat x/token`), поэтому папку и всех её предков переименовать и удалить нельзя (`file-write-unlink` на каждого
 * предка); создавать и менять файлы внутри можно. Запрет наследуют все потомки (Bash, npm, node); обход через
 * симлинк, жёсткую ссылку, cp, mv файла и папки Seatbelt отбивает (тесты в test/engine-sandbox.test.ts).
 * Seatbelt сравнивает настоящий путь, поэтому в профиле — и путь как задан, и через realpath (симлинк SHEBERHANA_HOME,
 * /var → /private/var, файл-симлинк).
 *
 * Обёртка ставит потомку маркер SHEBERHANA_SANDBOXED=1 (через /usr/bin/env внутри песочницы). Процесс с этим маркером,
 * у которого проба показала, что вложенный sandbox-exec не применяется, — в нашей песочнице (тесты при `sheber done`:
 * проверку сервис тоже запускает через sandboxed()) — без своей обёртки: наш запрет и так наследуется, а вложенный
 * sandbox-exec упал бы кодом 71. Маркер при работающей песочнице (унаследован сервисом от агента) обёртку не снимает.
 * Без маркера, а вложенный sandbox-exec
 * не применяется (чужая песочница: codex и т.п.) — отказ запуска с понятной ошибкой, а не запуск без защиты.
 *
 * Запуск через launchd (`open`, `launchctl`, `osascript`) профиль не наследует — эти программы запрещены по пути,
 * а службы Launch Services — целиком (запуск приложений не работает и из копии `open`). Прямой вызов launchd копией
 * `launchctl` или своей программой не закрыт (sandboxProfile, «Что не защищено»).
 *
 * Кроме секретов SHEBERHANA_HOME закрыт вход других инструментов в домашней папке владельца (TOOL_SECRET_FILES:
 * `~/.codex/auth.json`).
 *
 * Ход чата проекта (EngineJob.chatIsolation → SandboxOptions.chat) — свой профиль: сверх секретов закрыты весь
 * SHEBERHANA_HOME (кроме папки чата и kbDir хода), папки других проектов и их папки Claude Code, свой проект — только на
 * чтение (chatSandboxRules, sandbox-chat.ts). Профиль исполнителей задач от этого не меняется: им sheberhana.db по-прежнему
 * доступна. Ход чата без песочницы не запускается вовсе, даже при `SHEBERHANA_ALLOW_UNSANDBOXED=1`: его изоляция от базы
 * доски и других проектов держится только на профиле.
 *
 * Строгий профиль (SandboxOptions.strict, настройка sandbox_mode = strict) — sandbox-strict.ts; в legacy профиль прежний.
 *
 * Нет sandbox-exec (любая ОС) — отказ запуска с ошибкой; без песочницы — только явным `SHEBERHANA_ALLOW_UNSANDBOXED=1`
 * в окружении сервиса (секреты агенту доступны) и одно предупреждение в лог.
 * Команда не нашлась — ошибка ENOENT без запуска (адаптер отдаёт прежний «не запустился»), а не запуск без песочницы.
 *
 * Codex не оборачиваем: внутри нашей песочницы его собственный Seatbelt падает (`sandbox_apply: Operation not
 * permitted`, код 71), а отключать его нельзя.
 */

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
/**
 * Файлы секретов в SHEBERHANA_HOME (имена — как в main.ts), недоступные агенту: ключ claude-api, токен владельца,
 * ключ Jev, ключ шифрования копий вне машины, токен бота Telegram, ключи web push, долгий токен Claude исполнителя
 * (вход под строгой песочницей, claude-login.ts).
 */
export const SECRET_FILES = ["anthropic-key", "token", "typesafe-key", "backup-key", "telegram-token", "vapid.json", "claude-oauth-token"] as const;

/**
 * Куда ведёт путь `p`, кроме него самого: realpath, если цель есть. Висящая ссылка (цели нет) — цель ссылки
 * (`readlink` от папки ссылки) и её форма через realpath папки: файл, созданный по ссылке позже, тоже закрыт.
 * Файла нет и это не ссылка — пусто (запрет по имени `p` даёт вызывающий).
 */
export function linkTargets(p: string): string[] {
  try {
    return [fs.realpathSync(p)];
  } catch {
    // цели нет или файла нет — ниже
  }
  let target: string;
  try {
    target = path.resolve(path.dirname(p), fs.readlinkSync(p));
  } catch {
    return []; // не ссылка и файла нет
  }
  const out = new Set([target]);
  try {
    out.add(path.join(fs.realpathSync(path.dirname(target)), path.basename(target)));
  } catch {
    // папки цели тоже нет
  }
  return [...out];
}

/** Абсолютные пути секретов: как заданы, через realpath папки и (если файл — симлинк, даже висящий) его цель. */
export function secretPaths(home: string): string[] {
  const dirs = [path.resolve(home)];
  try {
    dirs.push(fs.realpathSync(home));
  } catch {
    // папки ещё нет — хватит заданной формы
  }
  const out = new Set<string>();
  for (const d of dirs) {
    for (const f of SECRET_FILES) {
      const p = path.join(d, f);
      out.add(p);
      // файла нет — запрещаем по имени: созданный позже тоже не прочитать
      for (const t of linkTargets(p)) out.add(t);
    }
  }
  return [...out];
}

/** Вход других инструментов в домашней папке владельца, недоступный агенту: OAuth codex (`codex login`). */
export const TOOL_SECRET_FILES = [".codex/auth.json"] as const;

/** Пути TOOL_SECRET_FILES в домашней папке: как заданы и цель (папка или файл — симлинк, даже висящий). */
export function toolSecretPaths(userHome: string): string[] {
  const out = new Set<string>();
  for (const f of TOOL_SECRET_FILES) {
    const p = path.join(path.resolve(userHome), f);
    out.add(p);
    for (const t of linkTargets(p)) out.add(t);
  }
  return [...out];
}

/**
 * Секреты аккаунтов движков (accounts.ts): конфиг, токены Claude и входы Codex всех аккаунтов, с целями ссылок.
 * `own` — аккаунт запуска: открывается только его вход Codex; токен, конфиг и чужие состояния закрыты.
 */
export function accountSecretPaths(home: string, own?: EngineAccountRef): string[] {
  const out = new Set<string>();
  for (const p of accountSecretFiles(home, own)) {
    out.add(p);
    for (const t of linkTargets(p)) out.add(t);
  }
  return [...out];
}

/** Всё, что агенту недоступно: секреты SHEBERHANA_HOME, аккаунтов и вход других инструментов в домашней папке, без повторов. */
export function deniedPaths(home: string, userHome: string = os.homedir(), own?: EngineAccountRef): string[] {
  const homes = [path.resolve(home)];
  try {
    homes.push(fs.realpathSync(home));
  } catch {
    // папки ещё нет
  }
  const accounts = homes.flatMap((h) => accountSecretPaths(h, own));
  return [...new Set([...secretPaths(home), ...accounts, ...toolSecretPaths(userHome)])];
}

/**
 * Строка SBPL в кавычках: обратная косая и кавычка экранированы. Управляющие символы (перевод строки, \r, \0 …)
 * не экранируем, а отказываем: профиль с ними не строим, адаптер отдаёт end с этой ошибкой, агент не стартует.
 */
export function sbplString(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new Error(`путь с управляющим символом не годится для профиля песочницы: ${JSON.stringify(s)}`);
  return `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/** Все папки над путями, до корня включительно, без повторов: их нельзя переименовать или удалить. */
export function ancestorDirs(paths: string[]): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    let d = path.dirname(p);
    for (;;) {
      out.add(d);
      const up = path.dirname(d);
      if (up === d) break;
      d = up;
    }
  }
  return [...out];
}

/**
 * Программы, которые запускают другую программу через launchd: её процесс не потомок агента и профиль не наследует,
 * поэтому агенту их запуск запрещён. Запрет по пути: копию или ссылку он не закрывает — по сути закрыт только
 * запуск приложений через Launch Services (LAUNCH_SERVICES), см. «Что не защищено» в sandboxProfile.
 */
export const LAUNCHD_EXECS = ["/usr/bin/open", "/bin/launchctl", "/usr/bin/osascript"] as const;

/**
 * Службы Launch Services (`mach-lookup`): через них `open`, AppleScript и любая программа запускают приложения
 * вне дерева процессов агента. Запрет действует на процесс, а не на путь программы: копия `open` тоже не найдёт
 * приложение. node, npm, git и сборка их не используют (проверено пробой npm run typecheck в песочнице).
 */
export const LAUNCH_SERVICES = [
  "com.apple.coreservices.launchservicesd",
  "com.apple.lsd.mapdb",
  "com.apple.lsd.modifydb",
] as const;

/**
 * Профиль Seatbelt: (allow default), запрет file-read* и file-write* на перечисленные пути (literal), запрет
 * file-write-unlink (переименование, удаление) на папки над ними — иначе папку переносят и читают файл по новому
 * пути, — запрет process-exec программ LAUNCHD_EXECS и mach-lookup служб LAUNCH_SERVICES.
 *
 * Что не защищено: launchd напрямую (копия `launchctl` или своя программа с API launchd — `launchctl submit` и т. п.)
 * запрет Launch Services не закрывает; запрет exec по пути копия обходит. Запрет exec любых файлов в рабочей копии
 * и /tmp не ставим: он ломает `npm run` (бинарники `node_modules/.bin` — «bad interpreter: Operation not permitted»).
 */
export function sandboxProfile(paths: string[], chat?: ChatRules): string {
  const lit = (ps: readonly string[]) => ps.map((p) => `(literal ${sbplString(p)})`).join(" ");
  const sub = (ps: readonly string[]) => ps.map((p) => `(subpath ${sbplString(p)})`).join(" ");
  const names = LAUNCH_SERVICES.map((s) => `(global-name ${sbplString(s)})`).join(" ");
  // профиль чата: в SBPL побеждает последнее подходящее правило — запрет папок целиком, свой проект обратно на чтение
  // и закрыт на запись, закрытое внутри своего проекта — снова, папки хода обратно, метаданные папок над своими и
  // ссылок, и только потом запрет секретов (секрет внутри разрешённой папки всё равно закрыт)
  const rule = (verb: string, ops: string, filter: string) => (filter === "" ? "" : `(${verb} ${ops} ${filter})\n`);
  const chatRules = chat
    ? rule("deny", "file-read* file-write*", sub(chat.deny)) +
      rule("allow", "file-read*", sub(chat.own)) +
      rule("deny", "file-write*", sub(chat.ownNoWrite)) +
      rule("deny", "file-read* file-write*", sub(chat.denyInOwn)) +
      rule("allow", "file-read* file-write*", sub(chat.allow)) +
      rule("allow", "file-read-metadata", lit(chat.metadata))
    : "";
  const unlink = chat ? [...new Set([...ancestorDirs(paths), ...ancestorDirs(chat.deny)])] : ancestorDirs(paths);
  return (
    `(version 1)\n(allow default)\n${chatRules}(deny file-read* file-write* ${lit(paths)})\n` +
    `(deny file-write-unlink ${lit(unlink)})\n(deny process-exec ${lit(LAUNCHD_EXECS)})\n` +
    `(deny mach-lookup ${names})\n`
  );
}

/** Путь команды так, как его нашёл бы spawn: с `/` — от cwd, иначе по PATH окружения процесса. Не нашлась — null. */
export function resolveBin(bin: string, env: NodeJS.ProcessEnv, cwd: string): string | null {
  const isExe = (f: string) => {
    try {
      if (!fs.statSync(f).isFile()) return false;
      fs.accessSync(f, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (bin.includes("/")) {
    const f = path.resolve(cwd, bin);
    return isExe(f) ? f : null;
  }
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const f = path.resolve(cwd, dir, bin);
    if (isExe(f)) return f;
  }
  return null;
}

export interface SandboxOptions {
  /** SHEBERHANA_HOME сервиса: в ней лежат файлы секретов. */
  home: string;
  /** Окружение процесса агента (для поиска команды по PATH). */
  env: NodeJS.ProcessEnv;
  /** Рабочая папка процесса. */
  cwd: string;
  /** Путь sandbox-exec (в тестах — несуществующий или настоящий). */
  sandboxExec?: string;
  /** Куда писать предупреждение «агент без песочницы». */
  warn?: (msg: string) => void;
  /**
   * У процесса маркер нашей песочницы. По умолчанию — SHEBERHANA_SANDBOXED=1 в окружении сервиса. Обёртку снимает только
   * вместе с исходом пробы nested и allowUnsandboxed.
   */
  inside?: boolean;
  /**
   * Нет sandbox-exec или процесс с маркером во вложенной песочнице — всё равно запускать без своей песочницы. Только
   * явным `SHEBERHANA_ALLOW_UNSANDBOXED=1` в окружении сервиса (allowUnsandboxed); по умолчанию — отказ запуска.
   */
  allowUnsandboxed?: boolean;
  /** Домашняя папка владельца (вход codex и др. — TOOL_SECRET_FILES); по умолчанию os.homedir(). */
  userHome?: string;
  /** Аккаунт запуска: открывается только его вход Codex (state/auth.json); чужие состояния, токены и accounts.json закрыты. */
  account?: EngineAccountRef | undefined;
  /** Ход чата проекта: профиль чата (chatSandboxRules) поверх запрета секретов. Нет — профиль исполнителя. */
  chat?: ChatIsolation | undefined;
  /** Строгий профиль (sandbox-strict.ts) для этого запуска; при `chat` не действует — у хода чата свой профиль. */
  strict?: StrictRun | undefined;
}

/** Отказ хода чата без своей песочницы: его изоляция от базы доски и других проектов — только в профиле. */
function chatUnsandboxed(why: string): string {
  return `[sheberhana] ход чата не запущен: ${why}, а без песочницы модели были бы доступны база доски, логи, чужие чаты и проекты ` +
    `(${ALLOW_UNSANDBOXED_VAR}=1 ход чата не разрешает)`;
}

/** Команда не нашлась: ошибка с кодом ENOENT, как у spawn, — адаптер отдаёт прежний «не запустился». */
export class CommandNotFound extends Error {
  readonly code = "ENOENT";
  constructor(bin: string) {
    super(`spawn ${bin} ENOENT`);
  }
}

/** Переменная окружения сервиса, которая разрешает запуск агентов без песочницы (значение "1"). */
export const ALLOW_UNSANDBOXED_VAR = "SHEBERHANA_ALLOW_UNSANDBOXED";

/** Разрешён ли запуск без песочницы: ровно `SHEBERHANA_ALLOW_UNSANDBOXED=1` в окружении сервиса. */
export function allowUnsandboxed(env: NodeJS.ProcessEnv): boolean {
  return env[ALLOW_UNSANDBOXED_VAR] === "1";
}

/** Маркер нашей песочницы: обёртка ставит его потомку, процесс с ним свою обёртку не вкладывает. */
export const SANDBOX_MARKER = "SHEBERHANA_SANDBOXED";

/** Код и сообщение вложенного sandbox-exec: процесс уже в (чьей-то) песочнице. */
export const NESTED_EXIT = 71;
const NESTED_RE = /sandbox_apply: Operation not permitted/;
export const PROBE_TIMEOUT_MS = 5_000;

/**
 * Исход пробы: ok — песочница применяется; nested — вложенный sandbox-exec не применяется (71 + sandbox_apply);
 * failed — таймаут, сбой запуска или иной код; missing — нет sandbox-exec.
 */
export type ProbeResult = "ok" | "nested" | "failed" | "missing";

const warned = new Set<string>();
const probes = new Map<string, Promise<ProbeResult>>();
const probed = new Map<string, ProbeResult>();

/**
 * Проба `sandbox-exec -p '(version 1)(allow default)' /usr/bin/true` (пустое окружение) — асинхронно, событийный цикл
 * не блокируется. Исход кэшируется на путь на всё время жизни процесса: проба одна, сколько бы ни было запусков.
 * Таймаут — процесс пробы убивается, исход failed, но из кэша сбрасывается (повтор при следующем вызове), а до повтора
 * sandboxed() видит failed и оборачивает. Синхронный сбой spawn — отказ промиса, он тоже не кэшируется.
 */
export function probeSandbox(sandboxExec: string = SANDBOX_EXEC, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  const known = probes.get(sandboxExec);
  if (known) return known;
  let timedOut = false;
  const p = new Promise<ProbeResult>((resolve, reject) => {
    if (!fs.existsSync(sandboxExec)) return resolve("missing");
    let stderr = "";
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const end = (r: ProbeResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: ReturnType<typeof cp.spawn>;
    try {
      child = cp.spawn(sandboxExec, ["-p", "(version 1)(allow default)", "/usr/bin/true"], { env: {}, stdio: ["ignore", "ignore", "pipe"] });
    } catch (e) {
      // синхронный сбой spawn — отказ промиса; ниже он не кэшируется, следующий вызов пробует заново
      done = true;
      return reject(e);
    }
    timer = setTimeout(() => {
      if (done) return;
      timedOut = true;
      child.kill("SIGKILL");
      end("failed");
    }, timeoutMs);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (s: string) => {
      stderr += s;
    });
    child.on("error", () => end("failed"));
    child.on("close", (code) => end(code === 0 ? "ok" : code === NESTED_EXIT && NESTED_RE.test(stderr) ? "nested" : "failed"));
  }).then(
    (r) => {
      // таймаут не кэшируется: следующий вызов пробует заново; до повтора исход — failed (запуск через обёртку)
      if (timedOut && probes.get(sandboxExec) === p) probes.delete(sandboxExec);
      probed.set(sandboxExec, r);
      return r;
    },
    (e: unknown) => {
      // отказ не кэшируется: следующий вызов пробует заново; до него исход — failed (запуск через обёртку)
      if (probes.get(sandboxExec) === p) probes.delete(sandboxExec);
      probed.set(sandboxExec, "failed");
      throw e;
    },
  );
  probes.set(sandboxExec, p);
  return p;
}

function warnOnce(key: string, msg: string, warn: (m: string) => void): void {
  if (warned.has(key)) return;
  warned.add(key);
  warn(msg);
}

/**
 * Команда запуска агента — через sandbox-exec, с маркером SHEBERHANA_SANDBOXED=1 у потомка.
 *
 * Нет sandbox-exec (на любой ОС) — ошибка: без песочницы агенту доступны файлы секретов из SECRET_FILES и вход codex.
 * Запуск без песочницы — только если allowUnsandboxed (`SHEBERHANA_ALLOW_UNSANDBOXED=1`), с одним предупреждением в лог на
 * путь sandbox-exec. sandbox-exec есть, а команда не нашлась — CommandNotFound: без песочницы ничего не запускаем
 * (spawn мог бы найти команду иначе, например по PATH по умолчанию), а адаптер отдаёт прежний «не запустился … ENOENT».
 *
 * Без обёртки ещё один случай: у процесса наш маркер, проба ответила «вложенность» и сервис явно разрешил запуск без
 * песочницы (allowUnsandboxed) — маркер не доказывает, что внешняя песочница наша; одно предупреждение на путь. Маркер
 * при иных исходах пробы — обёртка. Проба ответила «вложенность», а маркера или разрешения нет — отказ: вместо команды
 * sh печатает ошибку и выходит кодом 71. Проба ещё не ответила — обёртка: не
 * применится — sandbox-exec сам упадёт, запуска без защиты нет. Пробу заранее ждёт probeSandbox() (так делает
 * проверка, runner/check.ts); sandboxed() лишь запускает её и читает исход.
 *
 * Ход чата (chat) в обоих случаях запуска без обёртки — ошибка, а не запуск: allowUnsandboxed разрешает агенту
 * секреты, но не базу доски и чужие проекты, а их ходу чата закрывает только профиль.
 */
export function sandboxed(
  bin: string,
  args: string[],
  {
    home,
    env,
    cwd,
    sandboxExec = SANDBOX_EXEC,
    warn = (m) => console.warn(m),
    inside = process.env[SANDBOX_MARKER] === "1",
    allowUnsandboxed = false,
    userHome,
    account,
    chat,
    strict,
  }: SandboxOptions,
): { bin: string; args: string[]; sandboxed: boolean; error?: string } {
  if (!fs.existsSync(sandboxExec)) {
    if (!allowUnsandboxed) {
      throw new Error(
        `нет ${sandboxExec}: агент не запущен — без песочницы ему доступны ${SECRET_FILES.join(", ")} в ${home} ` +
          `(запуск без песочницы — только ${ALLOW_UNSANDBOXED_VAR}=1)`,
      );
    }
    if (chat) throw new Error(chatUnsandboxed(`нет ${sandboxExec}`));
    warnOnce(
      sandboxExec,
      `[sheberhana] нет ${sandboxExec}, ${ALLOW_UNSANDBOXED_VAR}=1: агенты запускаются без песочницы — файлы ` +
        `${SECRET_FILES.join(", ")} в ${home} им доступны`,
      warn,
    );
    return { bin, args, sandboxed: false };
  }
  const exe = resolveBin(bin, env, cwd);
  if (exe === null) throw new CommandNotFound(bin);
  probeSandbox(sandboxExec).catch((e: unknown) => {
    warn(`[sheberhana] проба ${sandboxExec} не запустилась: ${e instanceof Error ? e.message : String(e)} — запуск через песочницу, проба повторится`);
  });
  // маркер сам по себе обёртку не снимает: только вместе с ответом пробы «вложенный sandbox-exec не применяется» и
  // явным разрешением сервиса (allowUnsandboxed) — маркер не доказывает, что внешняя песочница наша
  if (inside && allowUnsandboxed && probed.get(sandboxExec) === "nested") {
    if (chat) throw new Error(chatUnsandboxed(`вложенный ${sandboxExec} не применяется`));
    warnOnce(
      `${sandboxExec}\0inside`,
      `[sheberhana] процесс уже в песочнице (${SANDBOX_MARKER}=1, вложенный ${sandboxExec} не применяется), ${ALLOW_UNSANDBOXED_VAR}=1: ` +
        `запуск без вложенной песочницы — что внешняя песочница наша, не проверяется`,
      warn,
    );
    return { bin, args, sandboxed: false };
  }
  if (probed.get(sandboxExec) === "nested") {
    const why = inside
      ? `процесс уже в песочнице (${SANDBOX_MARKER}=1), но что она наша, проверить нельзя (снять вложенную обёртку — только ${ALLOW_UNSANDBOXED_VAR}=1)`
      : `процесс в чужой песочнице (нет ${SANDBOX_MARKER}=1)`;
    const error = `[sheberhana] отказ запуска: ${sandboxExec} не применяется — ${why}, без своей песочницы ${SECRET_FILES.join(", ")} в ${home} были бы доступны`;
    warnOnce(`${sandboxExec}\0nested\0${inside ? "inside" : "foreign"}`, error, warn);
    return { bin: "/bin/sh", args: ["-c", `echo "$1" >&2; exit ${NESTED_EXIT}`, "sheberhana-sandbox", error], sandboxed: false, error };
  }
  const secrets = deniedPaths(home, userHome, account);
  const profile = chat
    ? sandboxProfile(secrets, chatSandboxRules(home, userHome ?? os.homedir(), chat))
    : strict
      ? strictProfile(secrets, strictRules(home, userHome ?? os.homedir(), strict))
      : sandboxProfile(secrets);
  return {
    bin: sandboxExec,
    args: ["-p", profile, "/usr/bin/env", `${SANDBOX_MARKER}=1`, exe, ...args],
    sandboxed: true,
  };
}
