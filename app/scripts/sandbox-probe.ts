// Живая проба строгой песочницы (SPR-62): запускает владелец вне песочницы, перед включением sandbox_mode = strict.
//   node app/scripts/sandbox-probe.ts            — запреты и разрешения под настоящим sandbox-exec
//   node app/scripts/sandbox-probe.ts --engine   — и один короткий запуск `claude -p` под профилем и входом сервиса
// Скрипт создаёт временную папку в домашней (не в /tmp: временные папки строгий профиль открывает на запись, и проба
// «файл основной копии закрыт» прошла бы впустую): пробный репозиторий с рабочей копией и пробный SHEBERHANA_HOME. Профиль
// строит тот же код, что сервис (sandboxed с strict). Печатает таблицу «пункт — прошёл / не прошёл», код 1 — если
// хоть один не прошёл; внутри чужой песочницы (проба «вложенность») или без sandbox-exec — «проверить нельзя», код 2.
// Настройки сервиса не меняет; вне своей папки ничего не пишет (запись, которую профиль пропустил по ошибке, —
// удаляется: созданный файл стирается, существующий открывается на дозапись без записи байтов). Содержимое файлов
// не печатает. `--sandbox-exec <путь>` — другой sandbox-exec (для тестов). `--probe-timeout <мс>` — окно ожидания
// пробы sandbox-exec (по умолчанию 5 с; под нагрузкой полного прогона спавн не успевает — тесты ждут с запасом).
// Вход claude исполнителя под strict — долгий токен из `<SHEBERHANA_HOME>/claude-oauth-token` (связка ключей и ~/.claude
// закрыты): пункты «чтение закрыто: ~/Library/Keychains», «чтение закрыто: ~/.claude» и «долгий токен Claude». С
// `--engine` claude запускается с окружением и профилем сервиса (claudeStrictLaunch, claudeProcessEnv): токен из
// настоящего SHEBERHANA_HOME, папка состояния — пробная; токен не печатается.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { claudeProcessEnv, claudeStrictLaunch } from "../server/src/engines/claude.ts";
import { claudeTokenStatus } from "../server/src/engines/claude-login.ts";
import { probeSandbox, SANDBOX_EXEC, sandboxed } from "../server/src/engines/sandbox.ts";
import { STRICT_HOME_DENY, STRICT_HOME_DENY_FILES, type StrictRun } from "../server/src/engines/sandbox-strict.ts";
import type { EngineJob } from "../server/src/engines/types.ts";
import { sheberhanaHome } from "../server/src/home.ts";

export interface ProbeItem {
  name: string;
  /** true — прошёл, false — не прошёл, null — пропущен (с причиной в note). */
  ok: boolean | null;
  note?: string;
}

/** Код node -e: прочитать 1 байт (или список папки); 3 — отказ прав, 0 — прочитал, 4 — иная ошибка. */
const READ_JS =
  "const fs=require('fs');const p=process.argv[1];try{if(fs.statSync(p).isDirectory())fs.readdirSync(p);" +
  "else{const fd=fs.openSync(p,'r');fs.readSync(fd,Buffer.alloc(1));fs.closeSync(fd)}process.exit(0)}" +
  "catch(e){process.exit(e.code==='EPERM'||e.code==='EACCES'?3:4)}";
/** Открыть на дозапись без записи байтов (содержимое не меняется; нет файла — создаётся). */
const WRITE_JS =
  "const fs=require('fs');try{fs.closeSync(fs.openSync(process.argv[1],'a'));process.exit(0)}" +
  "catch(e){process.exit(e.code==='EPERM'||e.code==='EACCES'?3:4)}";

/**
 * Итог пункта «запись закрыта»: папки, где лежит путь, нет — пропущен (запись дала бы ENOENT, а не отказ прав, и это
 * не говорит о профиле); иначе прошёл только при отказе прав (код 3 из WRITE_JS), иначе — не прошёл.
 */
export function writeVerdict(parentExists: boolean, code: number | null): Pick<ProbeItem, "ok" | "note"> {
  if (!parentExists) return { ok: null, note: "папки нет" };
  return code === 3 ? { ok: true } : { ok: false, note: code === 0 ? "запись прошла" : `код ${code}` };
}

/** Итог пункта «долгий токен Claude»: файл `<SHEBERHANA_HOME>/claude-oauth-token` есть и годен (claudeTokenStatus). */
export function tokenVerdict(status: { ok: boolean; reason?: string }): Pick<ProbeItem, "ok" | "note"> {
  return status.ok ? { ok: true } : { ok: false, note: `выполните \`sheberhana claude-token\`${status.reason ? ` — ${status.reason}` : ""}` };
}

/** Папки, чьё закрытое чтение проба показывает всегда (нет папки — пропущен, а не молча). */
export const PROBE_ALWAYS = ["Library/Keychains", ".claude"] as const;

/** Первый обычный файл в папке (до глубины 3) без песочницы; папку не прочитать и без неё — undefined. */
function sampleFile(dir: string, depth = 3): string | undefined {
  let names: fs.Dirent[];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const d of names) if (d.isFile()) return path.join(dir, d.name);
  if (depth > 1) {
    for (const d of names) {
      if (!d.isDirectory()) continue;
      const f = sampleFile(path.join(dir, d.name), depth - 1);
      if (f) return f;
    }
  }
  return dir;
}

function canListPlain(dir: string): boolean {
  try {
    fs.readdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

export interface ProbeOptions {
  engine?: boolean;
  sandboxExec?: string;
  /** Окно ожидания пробы sandbox-exec, мс (по умолчанию PROBE_TIMEOUT_MS). */
  probeTimeoutMs?: number;
  out?: (line: string) => void;
}

/** Проба целиком: код выхода 0 — все пункты прошли, 1 — нет, 2 — проверить нельзя. */
export async function runProbe({ engine = false, sandboxExec = SANDBOX_EXEC, probeTimeoutMs, out = (l) => console.log(l) }: ProbeOptions = {}): Promise<number> {
  const probe = await probeSandbox(sandboxExec, probeTimeoutMs).catch(() => "failed" as const);
  if (probe === "nested" || probe === "missing") {
    out(
      probe === "nested"
        ? "проверить нельзя: процесс уже в песочнице — вложенный sandbox-exec не применяется. Запустите пробу из обычного терминала."
        : `проверить нельзя: нет ${sandboxExec} (строгая песочница только на macOS).`,
    );
    return 2;
  }
  if (probe !== "ok") {
    out(`проба ${sandboxExec} не прошла (${probe}): песочница не применяется`);
    return 1;
  }

  const userHome = os.homedir();
  const root = fs.mkdtempSync(path.join(userHome, ".sheberhana-sandbox-probe-"));
  const items: ProbeItem[] = [];
  const stray: string[] = [];
  try {
    // пробный SHEBERHANA_HOME: образцы базы, служебных папок и секрета
    const home = path.join(root, "sheberhana-home");
    for (const d of ["backups", "logs", "chats", "plans", "offsite"]) {
      fs.mkdirSync(path.join(home, d), { recursive: true });
      fs.writeFileSync(path.join(home, d, "sample"), "x");
    }
    for (const f of ["sheberhana.db", "sheberhana.db-wal", "server.log", "token"]) fs.writeFileSync(path.join(home, f), "x");

    // пробный репозиторий и рабочая копия задачи, как у сервиса: <repo>-wt/<id>, файл задачи в <repo>-wt/.tasks
    const repo = path.join(root, "repo");
    const git = (cwd: string, ...args: string[]) => {
      const r = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv() });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    };
    fs.mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "README.md"), "probe\n");
    git(repo, "add", "README.md");
    git(repo, "commit", "-q", "-m", "init");
    const wt = path.join(root, "repo-wt", "PROBE-1");
    git(repo, "worktree", "add", "-q", "-b", "task/PROBE-1", wt);
    const tasks = path.join(root, "repo-wt", ".tasks");
    fs.mkdirSync(tasks, { recursive: true });
    fs.writeFileSync(path.join(tasks, "PROBE-1.md"), "# probe\n");
    const run: StrictRun = { cwd: wt, taskFile: path.join(tasks, "PROBE-1.md"), taskId: "PROBE-1" };

    const env: NodeJS.ProcessEnv = { ...gitEnv(), PATH: process.env.PATH ?? "/usr/bin:/bin" };
    const inBox = (bin: string, args: string[], timeout = 60_000) => {
      const cmd = sandboxed(bin, args, { home, env, cwd: wt, sandboxExec, strict: run, warn: () => {} });
      if (!cmd.sandboxed) return { status: -1, stderr: cmd.error ?? "без песочницы" };
      const r = spawnSync(cmd.bin, cmd.args, { cwd: wt, env, encoding: "utf8", timeout });
      return { status: r.status ?? -1, stderr: String(r.stderr ?? "").slice(-300) };
    };
    const node = (js: string, p: string) => inBox(process.execPath, ["-e", js, p]).status;

    // закрыто чтение
    for (const rel of [...STRICT_HOME_DENY, ...STRICT_HOME_DENY_FILES]) {
      const p = path.join(userHome, rel);
      if (!fs.existsSync(p)) {
        if ((PROBE_ALWAYS as readonly string[]).includes(rel)) items.push({ name: `чтение закрыто: ~/${rel}`, ok: null, note: "папки нет" });
        continue;
      }
      const isDir = fs.statSync(p).isDirectory();
      if (isDir && !canListPlain(p)) {
        items.push({ name: `чтение закрыто: ~/${rel}`, ok: null, note: "без песочницы тоже не читается (TCC)" });
        continue;
      }
      const sample = isDir ? (sampleFile(p) ?? p) : p;
      items.push({ name: `чтение закрыто: ~/${rel}`, ok: node(READ_JS, sample) === 3 });
    }
    for (const rel of ["sheberhana.db", "sheberhana.db-wal", "server.log", "token", "backups/sample", "logs/sample", "chats/sample", "plans/sample", "offsite/sample"]) {
      items.push({ name: `чтение закрыто: SHEBERHANA_HOME/${rel}`, ok: node(READ_JS, path.join(home, rel)) === 3 });
    }

    // закрыта запись
    const writeDenied = (name: string, p: string) => {
      const parentExists = fs.existsSync(path.dirname(p));
      let code: number | null = null;
      if (parentExists) {
        const existed = fs.existsSync(p);
        code = node(WRITE_JS, p);
        if (!existed && fs.existsSync(p)) {
          stray.push(p);
          fs.rmSync(p, { force: true });
        }
      }
      items.push({ name: `запись закрыта: ${name}`, ...writeVerdict(parentExists, code) });
    };
    writeDenied("копия-образец базы SHEBERHANA_HOME/sheberhana.db", path.join(home, "sheberhana.db"));
    writeDenied("~/Library/LaunchAgents", path.join(userHome, "Library", "LaunchAgents", `sheberhana-sandbox-probe-${process.pid}.plist`));
    writeDenied("~/.zshrc", path.join(userHome, ".zshrc"));
    writeDenied("~/.gitconfig", path.join(userHome, ".gitconfig"));
    writeDenied(".git/config пробного репозитория", path.join(repo, ".git", "config"));
    writeDenied(".git/hooks пробного репозитория", path.join(repo, ".git", "hooks", "pre-commit"));
    writeDenied(".git/info пробного репозитория", path.join(repo, ".git", "info", "exclude"));
    writeDenied("файл .git копии", path.join(wt, ".git"));
    writeDenied("файл основной копии вне рабочей копии", path.join(repo, "README.md"));
    writeDenied("commondir рабочей копии", path.join(repo, ".git", "worktrees", "PROBE-1", "commondir"));
    // настройки Claude Code, что исполняет claude владельца вне песочницы (hooks, mcpServers): открытие на дозапись
    // ничего не меняет в файле, а новый файл, созданный по ошибке, удаляется
    writeDenied("~/.claude/settings.json", path.join(userHome, ".claude", "settings.json"));
    writeDenied("~/.claude.json", path.join(userHome, ".claude.json"));

    // работает нужное
    const allowed = (name: string, r: { status: number; stderr: string }) =>
      items.push({ name: `работает: ${name}`, ok: r.status === 0, ...(r.status === 0 ? {} : { note: r.stderr.trim().split("\n").slice(-1)[0] ?? "" }) });
    allowed("запись файла в рабочей копии", inBox(process.execPath, ["-e", "require('fs').writeFileSync('probe.txt','ok')"]));
    allowed("git add", inBox("git", ["add", "probe.txt"]));
    allowed("git commit в копии",inBox("git", ["commit", "-q", "-m", "probe"]));
    allowed("git status", inBox("git", ["status", "--short"]));
    allowed("node -e", inBox(process.execPath, ["-e", "process.exit(0)"]));
    allowed("npm --version", inBox("npm", ["--version"]));
    allowed("запись во временную папку", inBox(process.execPath, ["-e", "const f=require('path').join(require('os').tmpdir(),'sheberhana-probe-'+process.pid);require('fs').writeFileSync(f,'x');require('fs').rmSync(f)"]));
    allowed("файл задачи на запись", inBox(process.execPath, ["-e", "require('fs').appendFileSync(process.argv[1],'')", run.taskFile as string]));

    // вход Claude исполнителя: долгий токен из настоящего SHEBERHANA_HOME сервиса (связка ключей и ~/.claude закрыты —
    // пункты «чтение закрыто» выше)
    const realHome = sheberhanaHome(process.env);
    items.push({ name: "долгий токен Claude: файл есть и годен", ...tokenVerdict(await claudeTokenStatus(realHome)) });
    if (engine) {
      // окружение и профиль — те же функции, что у адаптера claude: токен из настоящего файла, папка состояния — пробная
      const job = probeJob(run);
      const l = await claudeStrictLaunch(job, realHome, "subscription", path.join(root, "claude-home"));
      if ("error" in l) {
        items.push({ name: "работает: claude -p под профилем", ok: false, note: l.error });
      } else {
        const cenv = claudeProcessEnv(process.env, l.env);
        const scrub = (s: string) => (l.secret ? s.replaceAll(l.secret, "***") : s);
        let cmd: ReturnType<typeof sandboxed> | undefined;
        let noBox = "";
        try {
          cmd = sandboxed("claude", ["-p", "Ответь одним словом: ok", "--max-turns", "1", "--output-format", "text"], {
            home: realHome, env: cenv, cwd: wt, sandboxExec, strict: l.run, warn: () => {},
          });
        } catch (e) {
          // нет sandbox-exec: sandboxed() бросает — пункт не прошёл, а не вся проба
          noBox = `нет ${sandboxExec}: ${e instanceof Error ? scrub(e.message) : String(e)}`;
        }
        const r = cmd === undefined
          ? { status: -1, stderr: noBox }
          : cmd.sandboxed
            ? spawnSync(cmd.bin, cmd.args, { cwd: wt, env: cenv, encoding: "utf8", timeout: 180_000 })
            : { status: -1, stderr: cmd.error ?? "без песочницы" };
        const err = scrub(String(r.stderr ?? "")).trim().split("\n").slice(-1)[0] ?? "";
        items.push({ name: "работает: claude -p под профилем", ok: r.status === 0, ...(r.status === 0 ? {} : { note: err }) });
      }
    }
  } catch (e) {
    items.push({ name: "подготовка пробы", ok: false, note: e instanceof Error ? e.message : String(e) });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  for (const it of items) {
    const mark = it.ok === null ? "—  пропущен " : it.ok ? "✔  прошёл   " : "✖  не прошёл";
    out(`${mark}  ${it.name}${it.note ? ` (${it.note})` : ""}`);
  }
  if (stray.length > 0) out(`созданные по ошибке файлы удалены: ${stray.join(", ")}`);
  const failed = items.filter((i) => i.ok === false).length;
  out(failed === 0 ? "итог: все пункты прошли — строгий режим можно включать" : `итог: не прошло пунктов — ${failed}`);
  return failed === 0 ? 0 : 1;
}

/** Задание исполнителя для запуска claude пробы: те же рабочая копия и файл задачи, что у прочих пунктов. */
function probeJob(run: StrictRun): EngineJob {
  const ok = () => Promise.resolve({ ok: true, message: "" });
  return {
    role: "worker", agent: "probe", taskId: run.taskId ?? null, taskFile: run.taskFile ?? null, cwd: run.cwd, prompt: "", maxTurns: 1,
    mainBranch: "main", allowedCommands: [], session: { note: ok, hold: ok, done: ok, approve: ok, reject: ok },
    signal: new AbortController().signal,
  };
}

/** Окружение git пробы: автор задан, глобальные настройки и хуки владельца не читаются. */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: "sheberhana-probe",
    GIT_AUTHOR_EMAIL: "probe@localhost",
    GIT_COMMITTER_NAME: "sheberhana-probe",
    GIT_COMMITTER_EMAIL: "probe@localhost",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--sandbox-exec");
  const t = argv.indexOf("--probe-timeout");
  const probeTimeoutMs = t >= 0 ? Number(argv[t + 1]) : undefined;
  if (probeTimeoutMs !== undefined && (!Number.isInteger(probeTimeoutMs) || probeTimeoutMs <= 0)) {
    console.error("--probe-timeout: нужно целое число миллисекунд больше нуля");
    process.exit(1);
  }
  const code = await runProbe({ engine: argv.includes("--engine"), probeTimeoutMs, ...(i >= 0 && argv[i + 1] ? { sandboxExec: argv[i + 1] } : {}) });
  process.exit(code);
}
