// Команда sheberhana: установить, обновить, запустить и остановить сервис, открыть сайт, посмотреть лог.
// На macOS сервис — служба launchd (см. launchd.ts). Все внешние действия идут через Deps,
// поэтому тесты подменяют команды, сеть и файлы и не трогают настоящие launchctl/git/npm.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { blockers, checkMachine, formatChecks } from "./doctor.ts";
import { LABEL, buildPlist, launchctl, parsePrint, plistPath, servicePath } from "./launchd.ts";
import type { ServiceState } from "./launchd.ts";

export const COMMANDS = ["install", "update", "start", "stop", "restart", "status", "open", "logs", "uninstall", "claude-token", "doctor", "help"] as const;
export type Command = (typeof COMMANDS)[number];

export type Args = { cmd: Command; force: boolean; follow: boolean; lines: number; tokenMode?: "status" | "remove" };

export const USAGE = `sheberhana — сервис и сайт sheberhana

  sheberhana install     зависимости, сборка сайта, служба launchd, открыть сайт (повторять можно)
  sheberhana update      git pull, зависимости, сборка, перезапуск; база остаётся   [--force]
                         (поставлена из npm — npx sheberhana@latest install)
  sheberhana start       запустить службу
  sheberhana stop        остановить службу                                           [--force]
  sheberhana restart     перезапустить службу                                        [--force]
  sheberhana status      служба, pid, версия, исполнители
  sheberhana open        открыть сайт в браузере со входом (одноразовая ссылка)
  sheberhana logs        хвост лога сервиса                                    [-n N] [-f]
  sheberhana uninstall   убрать службу; база и ~/.sheberhana остаются                     [--force]
  sheberhana claude-token  токен Claude из stdin в файл сервиса, без показа        [--status] [--remove]
  sheberhana doctor      проверить машину: Node, git, Claude Code и вход в него, другие движки

--force — не проверять, что очередь свободна (живые исполнители, задачи в work/review, done без слияния).
Из npm без установки: npx sheberhana <команда>; npx sheberhana без команды — install.`;

export function parseArgs(argv: string[]): Args | { error: string } {
  const out: Args = { cmd: "help", force: false, follow: false, lines: 50 };
  let cmd: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--force") out.force = true;
    else if (a === "--status") out.tokenMode = "status";
    else if (a === "--remove") out.tokenMode = "remove";
    else if (a === "-f" || a === "--follow") out.follow = true;
    else if (a === "-h" || a === "--help") cmd = cmd ?? "help";
    else if (a === "-n" || a === "--lines") {
      const v = argv[++i];
      const n = Number(v);
      if (!v || !Number.isInteger(n) || n <= 0) return { error: `${a}: ожидается целое число больше нуля` };
      out.lines = n;
    } else if (a.startsWith("-")) return { error: `неизвестный ключ: ${a}` };
    else if (cmd === undefined) cmd = a;
    else return { error: `лишний аргумент: ${a}` };
  }
  if (cmd !== undefined) {
    if (!(COMMANDS as readonly string[]).includes(cmd)) return { error: `неизвестная команда: ${cmd}` };
    out.cmd = cmd as Command;
  }
  if (out.tokenMode && out.cmd !== "claude-token") return { error: `--${out.tokenMode} только для claude-token` };
  return out;
}

// ---- очередь: можно ли перезапускать ----

export type RunnerInfo = { project_id: number; name: string; task_id: string | null; alive: boolean };
export type TaskInfo = { id: string; project_id: number; status: string; merged?: string; title?: string };

/** Почему перезапуск оборвёт работу; пусто — можно. */
export function busyReasons(runners: RunnerInfo[], tasks: TaskInfo[]): string[] {
  const out: string[] = [];
  for (const r of runners.filter((r) => r.alive)) {
    out.push(`исполнитель ${r.name} (проект ${r.project_id})${r.task_id ? ` — ${r.task_id}` : ""}`);
  }
  for (const t of tasks) {
    if (t.status === "work" || t.status === "review") out.push(`${t.id} — ${t.status}`);
  }
  return out;
}

// ---- окружение ----

export type RunResult = { code: number; stdout: string };
export type RunOptions = { cwd?: string; capture?: boolean };

export type Deps = {
  platform: NodeJS.Platform;
  uid: number;
  env: NodeJS.ProcessEnv;
  userHome: string;
  appDir: string;
  node: string;
  nodeVersion: string;
  run(cmd: string, args: string[], opts?: RunOptions): Promise<RunResult>;
  fetch(url: string, init?: { method?: string; headers?: Record<string, string> }): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
  readFile(file: string): string | undefined;
  /** Время изменения файла; undefined — файла нет. */
  fileMtime(file: string): Date | undefined;
  /** Записать секрет атомарно: временный файл 0600 рядом, затем переименование. */
  writeSecretFile(file: string, data: string): void;
  /** Прочитать токен: из терминала без эха (prompt — приглашение), из трубы — целиком. */
  readSecretInput(prompt: string): Promise<string>;
  now(): Date;
  writeFile(file: string, data: string): void;
  removeFile(file: string): void;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  /** Сколько ждать /api/health после запуска, мс. */
  healthTimeoutMs?: number;
  /** Положить ссылки команд в каталог dir на файл target; не задан — ссылки не ставятся. */
  linkCommands?(dir: string, target: string): LinkResult[];
};

export type LinkResult = { name: string; state: "created" | "updated" | "same" | "foreign"; link: string };

/** Имена команд, доступных из ~/.local/bin: оба ведут на bin/sheberhana. */
export const LINK_NAMES = ["sheberhana", "sheber"];

/** Ссылки команд: свою прежнюю (на …/bin/sheberhana) обновляем, чужой файл не трогаем. Ошибки ФС — Fail. */
export function linkCommandFiles(dir: string, target: string, names: string[] = LINK_NAMES): LinkResult[] {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    throw new Fail(`не удалось создать ${dir}: ${(e as Error).message}`);
  }
  return names.map((name) => {
    const link = path.join(dir, name);
    let old: string | undefined;
    try {
      old = fs.readlinkSync(link);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") old = undefined;
      else if (code === "EINVAL") return { name, state: "foreign" as const, link }; // обычный файл
      else throw new Fail(`не удалось прочитать ${link}: ${(e as Error).message}`);
    }
    if (old === target) return { name, state: "same" as const, link };
    if (old !== undefined && !/(^|\/)bin\/sheberhana$/.test(old)) return { name, state: "foreign" as const, link };
    try {
      if (old !== undefined) fs.unlinkSync(link);
      fs.symlinkSync(target, link);
    } catch (e) {
      throw new Fail(`не удалось положить ссылку ${link}: ${(e as Error).message}`);
    }
    return { name, state: old === undefined ? ("created" as const) : ("updated" as const), link };
  });
}

type Ctx = Deps & { port: number; home: string; url: string; plist: string; logFile: string };

function context(d: Deps): Ctx {
  const port = Number(d.env.SHEBERHANA_PORT ?? 4310);
  const home = d.env.SHEBERHANA_HOME || path.join(d.userHome, ".sheberhana");
  return { ...d, port, home, url: `http://127.0.0.1:${port}`, plist: plistPath(d.userHome), logFile: path.join(home, "server.log") };
}

export class Fail extends Error {}

async function must(c: Ctx, cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  c.log(`$ ${cmd} ${args.join(" ")}`);
  const res = await c.run(cmd, args, opts);
  if (res.code !== 0) throw new Fail(`не удалось: ${cmd} ${args.join(" ")} (код ${res.code})`);
  return res;
}

/** Сервис не отвечает вовсе: сеть, таймаут, отказ соединения. */
class Down extends Error {}

/** Единственный путь запроса к сервису: всегда с токеном. Down — не отвечает, Fail — нет токена или ответил ошибкой. */
async function api<T>(c: Ctx, url: string, method: "GET" | "POST" = "GET"): Promise<T> {
  const token = c.readFile(path.join(c.home, "token"))?.trim();
  if (!token) throw new Fail(`нет токена ${path.join(c.home, "token")}`);
  let res: Awaited<ReturnType<Ctx["fetch"]>>;
  try {
    const headers = { authorization: `Bearer ${token}` };
    res = await c.fetch(`${c.url}${url}`, method === "GET" ? { headers } : { method, headers });
  } catch (err) {
    throw new Down((err as Error).message);
  }
  if (!res.ok) throw new Fail(`${url}: ответ ${res.status}`);
  return (await res.json()) as T;
}

type HealthOk = {
  version: string;
  site_url?: string | null;
  site_url_public?: boolean;
  site_url_hint?: string | null;
};

type Health = HealthOk | { down: true } | { error: string };

type HealthBody = {
  ok?: boolean;
  version?: string;
  site_url?: unknown;
  site_url_public?: unknown;
  site_url_hint?: unknown;
};

async function healthCheck(c: Ctx): Promise<Health> {
  try {
    const body = await api<HealthBody>(c, "/api/health");
    if (!body.ok) return { error: "/api/health: сервис сообщил, что не готов" };
    return {
      version: String(body.version ?? "?"),
      ...(typeof body.site_url === "string" || body.site_url === null ? { site_url: body.site_url } : {}),
      ...(typeof body.site_url_public === "boolean" ? { site_url_public: body.site_url_public } : {}),
      ...(typeof body.site_url_hint === "string" || body.site_url_hint === null ? { site_url_hint: body.site_url_hint } : {}),
    };
  } catch (err) {
    if (err instanceof Down) return { down: true };
    return { error: (err as Error).message };
  }
}

function siteUrlLine(h: HealthOk): string | undefined {
  if (h.site_url_public === false) {
    const addr = h.site_url?.trim() || "не задан";
    const hint = h.site_url_hint?.trim();
    return `сайт для людей: ${addr} (предупреждение: недоступен)${hint ? ` — ${hint}` : ""}`;
  }
  if (h.site_url_public === true && h.site_url?.trim()) {
    return `сайт для людей: ${h.site_url.trim()}`;
  }
  return undefined;
}

/** Версия работающего сервиса; undefined — не отвечает или ответил ошибкой. */
async function health(c: Ctx): Promise<{ version: string } | undefined> {
  const h = await healthCheck(c);
  return "version" in h ? h : undefined;
}

/** Ждать ответа сервиса; oldPid — ответ прежнего процесса не считается, пока pid службы не сменится. */
async function waitHealth(c: Ctx, oldPid?: number): Promise<{ version: string }> {
  const timeout = c.healthTimeoutMs ?? 30_000;
  const step = 500;
  let last = "";
  for (let waited = 0; ; waited += step) {
    const fresh = oldPid === undefined || (await state(c)).pid !== oldPid;
    const h = fresh ? await healthCheck(c) : { down: true as const };
    if ("version" in h) return h;
    if ("error" in h) last = h.error;
    if (waited >= timeout) {
      const why = last ? `ответил ошибкой: ${last}` : "не ответил";
      throw new Fail(`сервис ${why} на ${c.url}/api/health за ${Math.round(timeout / 1000)} с — смотрите sheberhana logs`);
    }
    await c.sleep(step);
  }
}

/** Отказ, если перезапуск оборвёт работу. Сервис не отвечает — работы нет, можно; ответил ошибкой — отказ. */
async function guard(c: Ctx, force: boolean, what: string): Promise<void> {
  if (force) return;
  const h = await healthCheck(c);
  if ("down" in h) return;
  if ("error" in h) throw new Fail(`не удалось проверить очередь: ${h.error}; --force — ${what} без проверки`);
  let reasons: string[];
  try {
    const runners = await api<RunnerInfo[]>(c, "/api/runners");
    const tasks = await api<TaskInfo[]>(c, "/api/tasks?status=work,review,done");
    reasons = busyReasons(runners, tasks);
  } catch (err) {
    throw new Fail(`не удалось проверить очередь: ${(err as Error).message}; --force — ${what} без проверки`);
  }
  if (reasons.length === 0) return;
  throw new Fail(`${what} сейчас оборвёт работу:\n${reasons.map((r) => `  - ${r}`).join("\n")}\nДождитесь конца или повторите с --force.`);
}

async function state(c: Ctx): Promise<ServiceState> {
  const res = await c.run("launchctl", launchctl.print(c.uid), { capture: true });
  return parsePrint(res.code, res.stdout);
}

function plistText(c: Ctx): string {
  const env: Record<string, string> = {};
  for (const k of ["SHEBERHANA_PORT", "SHEBERHANA_HOME", "SHEBERHANA_WEB_DIST", "SHEBERHANA_BACKUP_DIR", "SHEBERHANA_SITE_URL"]) {
    const v = c.env[k];
    if (v) env[k] = v;
  }
  return buildPlist({
    node: c.node,
    appDir: c.appDir,
    log: c.logFile,
    path: servicePath(c.node, c.env.PATH, c.userHome),
    env,
  });
}

/** Записать plist; true — файл изменился. */
function writePlist(c: Ctx): boolean {
  const text = plistText(c);
  if (c.readFile(c.plist) === text) return false;
  c.writeFile(c.plist, text);
  c.log(`служба: ${c.plist}`);
  return true;
}

/** Загрузить службу заново (после правки plist) или перезапустить работающую; вернуть pid прежнего процесса. */
async function reload(c: Ctx, changed: boolean): Promise<number | undefined> {
  const s = await state(c);
  if (s.loaded && !changed) {
    await must(c, "launchctl", launchctl.kickstart(c.uid, true), { capture: true });
    return s.pid;
  }
  if (s.loaded) await must(c, "launchctl", launchctl.bootout(c.uid), { capture: true });
  await must(c, "launchctl", launchctl.bootstrap(c.uid, c.plist), { capture: true });
  return s.pid;
}

function manualStart(c: Ctx): string {
  return `cd ${path.join(c.appDir, "server")} && NODE_USE_SYSTEM_CA=1 node src/main.ts`;
}

function needMac(c: Ctx): void {
  if (c.platform !== "darwin") throw new Fail(`служба пока только для macOS; запуск вручную:\n  ${manualStart(c)}`);
}

function needInstalled(c: Ctx): void {
  if (c.readFile(c.plist) === undefined) throw new Fail("служба не установлена: сначала sheberhana install");
}

/** Начало пути одноразовой ссылки входа (server/src/api/owner-login.ts). */
const OWNER_LINK_PREFIX = "/login/owner/";

/** Одноразовая ссылка входа владельца (действует минуту); не вышло — причина для вывода. */
async function ownerLink(c: Ctx): Promise<{ url: string } | { why: string }> {
  try {
    const body = await api<unknown>(c, "/api/owner-login", "POST");
    // ответ не объект (null, строка, массив) или без строки path — понятная причина, а не TypeError
    if (typeof body !== "object" || body === null || Array.isArray(body)) return { why: "сервис ответил без ссылки входа" };
    const p = (body as { path?: unknown }).path;
    if (typeof p !== "string" || !p.startsWith(OWNER_LINK_PREFIX) || !/^[A-Za-z0-9_-]+$/.test(p.slice(OWNER_LINK_PREFIX.length))) {
      return { why: "сервис не выдал ссылку входа" };
    }
    return { url: `${c.url}${p}` };
  } catch (err) {
    if (err instanceof Down) return { why: `сервис не отвечает на ${c.url} — запустите sheberhana start` };
    return { why: `ссылку входа получить не удалось (${(err as Error).message})` };
  }
}

/**
 * Открыть сайт со входом: сайт сам куку с токеном не ставит, поэтому команда берёт у сервиса одноразовую ссылку
 * и открывает её. Код ссылки печатается, только если браузер открыть не удалось. Ссылки нет — открывается
 * адрес сайта, как раньше: там будет экран «Вход».
 */
async function openSite(c: Ctx): Promise<void> {
  const opener = c.platform === "darwin" ? "open" : c.platform === "win32" ? "explorer" : "xdg-open";
  const link = await ownerLink(c);
  if ("why" in link) c.log(`${link.why}; сайт откроется без входа (экран «Вход»)`);
  const target = "url" in link ? link.url : c.url;
  const res = await c.run(opener, [target], { capture: true });
  if (res.code !== 0) c.log(`откройте в браузере${"url" in link ? " в течение минуты" : ""}: ${target}`);
  else c.log(`сайт: ${c.url}${"url" in link ? " (вход по одноразовой ссылке)" : ""}`);
}

/** Приложение из пакета npm (копия bin/bootstrap.js в папке данных): сайт уже собран, обновление — из npm, не git. */
function packaged(c: Ctx): boolean {
  return c.readFile(path.join(c.appDir, "PACKAGED")) !== undefined;
}

/** Зависимости и сборка сайта: в копии из пакета — только зависимости сервиса, сайт собран в пакете. */
async function prepare(c: Ctx): Promise<void> {
  if (packaged(c)) {
    await must(c, "npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: c.appDir });
    return;
  }
  await must(c, "npm", ["ci"], { cwd: c.appDir });
  await must(c, "npm", ["run", "build"], { cwd: c.appDir });
}

function repoVersion(c: Ctx): string {
  const text = c.readFile(path.join(c.appDir, "package.json"));
  try {
    return String((JSON.parse(text ?? "{}") as { version?: string }).version ?? "?");
  } catch {
    return "?";
  }
}

// ---- подкоманды ----

/** Проверка машины: строки ✓/✗ с подсказками; вернуть, нет ли обязательного (Node, git). */
async function machine(c: Ctx): Promise<{ ok: boolean; problems: number }> {
  const lines = await checkMachine((cmd, args) => c.run(cmd, args, { capture: true }), { nodeVersion: c.nodeVersion, platform: c.platform });
  c.log(`машина:\n${formatChecks(lines)}`);
  return { ok: blockers(lines).length === 0, problems: lines.filter((l) => !l.ok).length };
}

async function doctor(c: Ctx): Promise<number> {
  const m = await machine(c);
  if (m.problems === 0) c.log("всё на месте");
  return m.ok ? 0 : 1;
}

/** Копия во временной папке (npx) исчезнет — ссылка на неё повисла бы. */
function temporaryApp(c: Ctx): boolean {
  return /(^|\/)_npx(\/|$)/.test(c.appDir) || c.appDir.startsWith(os.tmpdir() + path.sep);
}

function linkCommands(c: Ctx): void {
  if (!c.linkCommands) return;
  if (packaged(c) && temporaryApp(c)) return;
  const dir = path.join(c.userHome, ".local", "bin");
  try {
    const res = c.linkCommands(dir, path.join(c.appDir, "bin", "sheberhana"));
    const ok = res.filter((r) => r.state !== "foreign");
    if (ok.length) c.log(`команды ${ok.map((r) => r.name).join(", ")}: ${dir}`);
    for (const r of res) if (r.state === "foreign") c.log(`${r.link} уже занят чужим файлом — не трогаю`);
  } catch (e) {
    if (!(e instanceof Fail)) throw e;
    c.log(`ссылки на команды не положены: ${e.message}`);
  }
}

async function install(c: Ctx, a: Args): Promise<void> {
  const major = Number(c.nodeVersion.split(".")[0]);
  if (!(major >= 24)) throw new Fail(`нужен Node.js 24 или новее, сейчас ${c.nodeVersion}`);
  // git и claude — до долгих шагов: без git сервис не работает, без claude — подсказка, что поставить
  if (!(await machine(c)).ok) throw new Fail("установка остановлена: поставьте то, что отмечено ✗, и повторите");
  if (c.platform === "darwin") {
    // повторная установка перезапускает уже работающую службу — проверяем очередь до долгих шагов
    if ((await state(c)).loaded) await guard(c, a.force, "переустановка");
  }
  await prepare(c);
  if (c.platform !== "darwin") {
    c.log(`служба пока только для macOS. Запуск вручную:\n  ${manualStart(c)}\nсайт: ${c.url}`);
    return;
  }
  const changed = writePlist(c);
  const old = await reload(c, changed);
  const h = await waitHealth(c, old);
  c.log(`sheberhana ${h.version} работает: ${c.url}; лог — ${c.logFile}`);
  linkCommands(c);
  if (packaged(c)) c.log("команда: npx sheberhana <команда> (status, open, logs, update…); постоянная — npm i -g sheberhana");
  await openSite(c);
}

/** Обновление копии из пакета: новая версия ставится той же командой из npm (копия рядом, служба — на неё). */
async function updatePackaged(c: Ctx, a: Args): Promise<void> {
  await guard(c, a.force, "обновление");
  await must(c, "npx", ["--yes", "sheberhana@latest", "install", ...(a.force ? ["--force"] : [])]);
  // команда, поставленная глобально, осталась прежней: её install вернул бы службу на старую копию
  c.log("если команда стоит глобально — обновите и её: npm i -g sheberhana@latest");
}

async function update(c: Ctx, a: Args): Promise<void> {
  needMac(c);
  needInstalled(c);
  if (packaged(c)) return updatePackaged(c, a);
  await guard(c, a.force, "обновление");
  const before = (await health(c))?.version ?? repoVersion(c);
  await must(c, "git", ["pull", "--ff-only"], { cwd: path.dirname(c.appDir) });
  await must(c, "npm", ["ci"], { cwd: c.appDir });
  await must(c, "npm", ["run", "build"], { cwd: c.appDir });
  // база не трогается: перед миграцией сервис сам кладёт копию в ~/.sheberhana/backups/
  const changed = writePlist(c);
  const old = await reload(c, changed);
  const after = (await waitHealth(c, old)).version;
  c.log(`версия: ${before} → ${after}`);
  linkCommands(c);
}

async function start(c: Ctx): Promise<void> {
  needMac(c);
  needInstalled(c);
  const s = await state(c);
  if (s.running && (await health(c))) {
    c.log(`уже работает: ${c.url}`);
    return;
  }
  if (s.loaded) await must(c, "launchctl", launchctl.kickstart(c.uid), { capture: true });
  else await must(c, "launchctl", launchctl.bootstrap(c.uid, c.plist), { capture: true });
  const h = await waitHealth(c);
  c.log(`sheberhana ${h.version} работает: ${c.url}`);
}

async function stop(c: Ctx, a: Args): Promise<void> {
  needMac(c);
  const s = await state(c);
  if (!s.loaded) {
    c.log("служба не запущена");
    return;
  }
  await guard(c, a.force, "остановка");
  // bootout выгружает службу — KeepAlive её не поднимет; при следующем входе RunAtLoad запустит снова
  await must(c, "launchctl", launchctl.bootout(c.uid), { capture: true });
  c.log("служба остановлена");
}

async function restart(c: Ctx, a: Args): Promise<void> {
  needMac(c);
  needInstalled(c);
  await guard(c, a.force, "перезапуск");
  const old = await reload(c, false);
  const h = await waitHealth(c, old);
  c.log(`sheberhana ${h.version} работает: ${c.url}`);
}

async function status(c: Ctx): Promise<number> {
  let code = 0;
  if (c.platform === "darwin") {
    const installed = c.readFile(c.plist) !== undefined;
    const s = await state(c);
    const svc = !installed ? "не установлена" : !s.loaded ? "остановлена" : s.running ? "работает" : "загружена, не работает";
    c.log(`служба ${LABEL}: ${svc}${s.pid ? `, pid ${s.pid}` : ""}${s.lastExit && !s.running ? `, последний выход: ${s.lastExit}` : ""}`);
  }
  const h = await healthCheck(c);
  if ("down" in h) {
    c.log(`сервис не отвечает на ${c.url}`);
    code = 1;
  } else if ("error" in h) {
    c.log(`сервис ответил ошибкой: ${h.error}`);
    code = 1;
  } else {
    c.log(`сервис: ${c.url}, версия ${h.version}`);
    const site = siteUrlLine(h);
    if (site) c.log(site);
    try {
      const runners = await api<RunnerInfo[]>(c, "/api/runners");
      c.log(`исполнителей: ${runners.filter((r) => r.alive).length}`);
    } catch (err) {
      c.log(`исполнители: не удалось узнать (${(err as Error).message})`);
    }
  }
  c.log(tokenLine(c));
  c.log(`лог: ${c.logFile}`);
  return code;
}

// ---- токен Claude ----

const TOKEN_FILE = "claude-oauth-token";
const TOKEN_LIFE_DAYS = 365;
const TOKEN_WARN_DAYS = 335;
const DAY_MS = 86_400_000;

function ymd(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Строка про файл токена: есть/нет, дата, примерный срок; старше 335 дней — предупреждение. Сам токен не читается. */
function tokenLine(c: Ctx): string {
  const m = c.fileMtime(path.join(c.home, TOKEN_FILE));
  if (!m) return "токен Claude: нет";
  const age = Math.floor((c.now().getTime() - m.getTime()) / DAY_MS);
  const until = new Date(m.getTime() + TOKEN_LIFE_DAYS * DAY_MS);
  const warn = age > TOKEN_WARN_DAYS ? " — скоро истечёт: выпустите новый (claude setup-token, затем sheberhana claude-token)" : "";
  return `токен Claude: есть, положен ${ymd(m)}, истекает примерно ${ymd(until)}${warn}`;
}

async function claudeToken(c: Ctx, a: Args): Promise<void> {
  const file = path.join(c.home, TOKEN_FILE);
  if (a.tokenMode === "status") {
    c.log(tokenLine(c));
    return;
  }
  if (a.tokenMode === "remove") {
    if (c.fileMtime(file) === undefined) {
      c.log("токена Claude нет — удалять нечего");
      return;
    }
    let mode: string | undefined;
    try {
      mode = (await api<{ mode?: string }>(c, "/api/sandbox-mode")).mode;
    } catch (err) {
      if (!(err instanceof Down)) throw new Fail(`не удалось узнать режим песочницы (${(err as Error).message}); токен не удалён`);
      c.log("предупреждение: сервис не отвечает — режим песочницы не проверен; если включён строгий режим, исполнители не запустятся, пока не положите токен снова");
    }
    if (mode === "strict") throw new Fail("токен нужен строгому режиму: сначала выключите строгий режим (PUT /api/sandbox-mode)");
    try {
      c.removeFile(file);
    } catch (err) {
      throw new Fail(`не удалось удалить ${file} (${(err as NodeJS.ErrnoException).code ?? "ошибка"}): проверьте права на папку`);
    }
    c.log(`токен удалён: ${file}`);
    return;
  }
  const token = (await c.readSecretInput("Вставьте токен из `claude setup-token` и нажмите Enter: ")).trim();
  if (!token) throw new Fail("токен пустой: вставьте его или передайте на stdin (pbpaste | sheberhana claude-token)");
  if (/[\r\n]/.test(token)) throw new Fail("на вводе несколько строк: нужен только токен, одной строкой");
  if (/\s/.test(token)) throw new Fail("в токене есть пробелы: скопируйте его целиком, без лишнего");
  if (/[\u0000-\u001f\u007f]/.test(token)) throw new Fail("в токене есть управляющие символы: скопируйте его целиком, без лишнего");
  if (!token.startsWith("sk-ant-oat")) c.log("предупреждение: токен начинается не с sk-ant-oat — возможно, это не долгий токен `claude setup-token`; сохраняю");
  c.writeSecretFile(file, token);
  const until = new Date(c.now().getTime() + TOKEN_LIFE_DAYS * DAY_MS);
  c.log(`токен сохранён: ${file}; действует около года — примерно до ${ymd(until)}`);
}

async function logs(c: Ctx, a: Args): Promise<void> {
  if (a.follow) {
    await c.run("tail", ["-n", String(a.lines), "-f", c.logFile]);
    return;
  }
  const text = c.readFile(c.logFile);
  if (text === undefined) throw new Fail(`лога пока нет: ${c.logFile}`);
  const lines = text.replace(/\n$/, "").split("\n");
  c.log(lines.slice(-a.lines).join("\n"));
}

async function uninstall(c: Ctx, a: Args): Promise<void> {
  needMac(c);
  const s = await state(c);
  if (s.loaded) {
    await guard(c, a.force, "удаление службы");
    await must(c, "launchctl", launchctl.bootout(c.uid), { capture: true });
  }
  if (c.readFile(c.plist) !== undefined) c.removeFile(c.plist);
  c.log(`служба убрана; база и данные остаются в ${c.home}`);
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  const a = parseArgs(argv);
  if ("error" in a) {
    deps.log(`sheberhana: ${a.error}\n\n${USAGE}`);
    return 2;
  }
  const c = context(deps);
  try {
    switch (a.cmd) {
      case "help":
        c.log(USAGE);
        return 0;
      case "install":
        await install(c, a);
        return 0;
      case "update":
        await update(c, a);
        return 0;
      case "start":
        await start(c);
        return 0;
      case "stop":
        await stop(c, a);
        return 0;
      case "restart":
        await restart(c, a);
        return 0;
      case "status":
        return await status(c);
      case "open":
        await openSite(c);
        return 0;
      case "claude-token":
        await claudeToken(c, a);
        return 0;
      case "doctor":
        return await doctor(c);
      case "logs":
        await logs(c, a);
        return 0;
      case "uninstall":
        await uninstall(c, a);
        return 0;
    }
  } catch (err) {
    if (err instanceof Fail) {
      c.log(`sheberhana: ${err.message}`);
      return 1;
    }
    throw err;
  }
}

// ---- настоящее окружение ----

/** Предел ввода из трубы: токен — около сотни символов, больше — явно не токен. */
export const SECRET_PIPE_MAX = 16 * 1024;

/** Поток ввода токена: process.stdin или подставной в тестах. */
export type SecretStdin = AsyncIterable<unknown> & { isTTY?: boolean; setEncoding(enc: BufferEncoding): unknown };

/** Ввод токена: терминал — без эха (readSecretTTY), труба — целиком, но не больше SECRET_PIPE_MAX. */
export async function readSecret(stdin: SecretStdin, write: (s: string) => unknown, prompt: string): Promise<string> {
  if (stdin.isTTY) return await readSecretTTY(stdin as unknown as SecretTTY, write, prompt);
  let data = "";
  stdin.setEncoding("utf8");
  for await (const chunk of stdin) {
    data += String(chunk);
    if (data.length > SECRET_PIPE_MAX) {
      throw new Fail(`на вводе больше ${SECRET_PIPE_MAX / 1024} КиБ — это не токен; передайте только вывод claude setup-token`);
    }
  }
  return data;
}

/** Терминал в raw-режиме: то, что нужно readSecretTTY. Подставляется в тестах. */
export type SecretTTY = {
  setRawMode(on: boolean): unknown;
  setEncoding(enc: BufferEncoding): unknown;
  resume(): unknown;
  pause(): unknown;
  on(ev: "data" | "end" | "close" | "error", fn: (arg?: unknown) => void): unknown;
  off(ev: "data" | "end" | "close" | "error", fn: (arg?: unknown) => void): unknown;
};

/** Ввод токена с терминала без эха. Enter — готово. Ctrl-C/Ctrl-D — отмена. Любой другой управляющий
 *  символ (ESC и стрелки, Backspace 0x7f, коды ниже 0x20) — сразу отказ: токен не правят руками, а
 *  тихо выкинутый ESC оставил бы «[A» в токене. Закрытый ввод до Enter — отказ, не зависание.
 *  В любом исходе raw-режим снимается. Токен не попадает ни в вывод, ни в текст ошибки. */
export function readSecretTTY(stdin: SecretTTY, write: (s: string) => unknown, prompt: string): Promise<string> {
  write(prompt);
  return new Promise<string>((resolve, reject) => {
    let buf = "";
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("close", onEnd);
      stdin.off("error", onEnd);
      try {
        stdin.setRawMode(false);
      } catch {
        // терминал уже закрыт — возвращать нечего
      }
      stdin.pause();
      write("\n");
      fn();
    };
    const onData = (chunk?: unknown) => {
      for (const ch of String(chunk ?? "")) {
        if (done) return;
        if (ch === "\r" || ch === "\n") return finish(() => resolve(buf));
        if (ch === "\u0003" || ch === "\u0004") return finish(() => reject(new Fail("ввод токена отменён; файл не менялся")));
        const code = ch.codePointAt(0) ?? 0;
        if (code < 0x20 || code === 0x7f) {
          return finish(() =>
            reject(new Fail("на вводе управляющий символ (стрелка, Backspace, Esc): токен не сохранён — запустите снова и вставьте токен целиком, ничего не правя")),
          );
        }
        buf += ch;
      }
    };
    const onEnd = () => finish(() => reject(new Fail("ввод закрыт до Enter: токен не сохранён")));
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("close", onEnd);
    stdin.on("error", onEnd);
    try {
      stdin.setRawMode(true);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "ошибка";
      return finish(() => reject(new Fail(`терминал не переключился в ввод без эха (${code}): передайте токен трубой — pbpaste | sheberhana claude-token`)));
    }
    stdin.resume();
  });
}

/** Атомарная запись секрета: временный файл 0600 рядом (имя — pid и случайные байты, flag wx), затем
 *  rename. Любая ошибка ФС, включая очистку временного файла, — Fail с кодом, без данных. */
export type SecretFs = Pick<typeof fs, "mkdirSync" | "writeFileSync" | "chmodSync" | "renameSync" | "rmSync">;

export function writeSecretFileAtomic(file: string, data: string, ops: SecretFs = fs): void {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    ops.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    ops.writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    ops.chmodSync(tmp, 0o600);
    ops.renameSync(tmp, file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "ошибка";
    let left = "";
    try {
      ops.rmSync(tmp, { force: true });
    } catch (rmErr) {
      left = `; временный файл ${tmp} не удалён (${(rmErr as NodeJS.ErrnoException).code ?? "ошибка"}) — удалите его руками`;
    }
    throw new Fail(`не удалось сохранить токен в ${file} (${code}): проверьте права и место на диске${left}`);
  }
}

export function realDeps(): Deps {
  return {
    platform: process.platform,
    uid: process.getuid?.() ?? 0,
    env: process.env,
    userHome: os.homedir(),
    appDir: fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, ""),
    node: process.execPath,
    nodeVersion: process.versions.node,
    run: (cmd, args, opts = {}) =>
      new Promise((resolve) => {
        const child = spawn(cmd, args, {
          cwd: opts.cwd,
          stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
        });
        let stdout = "";
        child.stdout?.on("data", (b: Buffer) => (stdout += b.toString()));
        child.stderr?.on("data", (b: Buffer) => (stdout += b.toString()));
        child.on("error", () => resolve({ code: 127, stdout }));
        child.on("exit", (code) => resolve({ code: code ?? 1, stdout }));
      }),
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(5000) }),
    readFile: (file) => {
      try {
        return fs.readFileSync(file, "utf8");
      } catch {
        return undefined;
      }
    },
    fileMtime: (file) => {
      try {
        return fs.statSync(file).mtime;
      } catch {
        return undefined;
      }
    },
    writeSecretFile: (file, data) => writeSecretFileAtomic(file, data),
    readSecretInput: (prompt) => readSecret(process.stdin, (s) => process.stderr.write(s), prompt),
    now: () => new Date(),
    linkCommands: (dir, target) => linkCommandFiles(dir, target),
    writeFile: (file, data) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    },
    removeFile: (file) => fs.rmSync(file, { force: true }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.log(line),
  };
}

export async function cli(argv = process.argv.slice(2)): Promise<never> {
  const d = realDeps();
  // лог службы пишет launchd: папка данных должна быть до первого запуска
  const home = d.env.SHEBERHANA_HOME || path.join(d.userHome, ".sheberhana");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  process.exit(await main(argv, d));
}

if (import.meta.main) await cli();
