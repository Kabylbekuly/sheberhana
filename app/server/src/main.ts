import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./api/app.ts";
import { loadDir } from "./api/autoload.ts";
import { redactPairUrl } from "./api/pair.ts";
import { createBoard } from "./core/board.ts";
import { EventBus } from "./core/bus.ts";
import { backupDir } from "./db/backup.ts";
import type { JobContext, JobHandle, JobModule } from "./jobs/job.ts";
import { openDb } from "./db/index.ts";
import { createAntigravityAdapter } from "./engines/antigravity.ts";
import { createClaudeApiAdapter } from "./engines/claude-api.ts";
import { createClaudeAdapter } from "./engines/claude.ts";
import { codexHomeDir, createCodexAdapter } from "./engines/codex.ts";
import { createQwenAdapter } from "./engines/qwen.ts";
import { startCliVersionCache } from "./engines/cli-versions.ts";
import { withModelLists } from "./engines/list-models.ts";
import type { EngineAdapter } from "./engines/types.ts";
import { ensureHome, sheberhanaHome } from "./home.ts";
import { osProbe } from "./runner/capacity.ts";
import { keepAwake } from "./runner/keep-awake.ts";
import { recoverAfterRestart } from "./runner/restart.ts";
import type { RestartReport } from "./runner/restart.ts";
import { loadOrCreateToken } from "./token.ts";
import { execClaudeUsage, execClaudeUsageFor } from "./quota/plan-claude.ts";
import { configurePlanUsage, onPlanRefreshed } from "./quota/plan-cache.ts";
import { applyAuthProbe } from "./quota/auth-gate.ts";
import { probeEngineAuth } from "./quota/plan-auth.ts";
import type { PlanAccountSource } from "./quota/plan-cache.ts";
import { engineAccountOrder, loadAccountsConfig, resolveAccountPaths } from "./engines/accounts.ts";
import { DEFAULT_ACCOUNT_ID } from "@sheberhana/shared";
import { execAgyUsage } from "./quota/plan-agy.ts";
import { execQwenModels } from "./quota/plan-qwen.ts";
import { hasSite, webDistDir } from "./api/site.ts";

// единый номер версии приложения — в корневом app/package.json
export function readVersion(): string {
  const file = new URL("../../package.json", import.meta.url);
  return (JSON.parse(fs.readFileSync(file, "utf8")) as { version: string }).version;
}

/** Папка фоновых процессов: файл `jobs/<имя>.ts` с `start(ctx)`; новый процесс = новый файл. */
export const JOBS_DIR = fileURLToPath(new URL("./jobs/", import.meta.url));

export function loadJobs(dir: string = JOBS_DIR) {
  return loadDir<JobModule>(dir, "start").filter(({ mod }) => typeof mod.start === "function");
}

export interface EngineOptions {
  /** Окружение сервиса (по умолчанию process.env); SHEBERHANA_HOME в нём заменяется на `home`. */
  env?: NodeJS.ProcessEnv;
  /** sandbox-exec для claude/claude-api/agy (в тестах — поддельный). */
  sandboxExec?: string;
  /** Домашняя папка владельца для codex (в тестах — временная). */
  userHome?: string;
}

/**
 * Движки исполнителей сервиса с SHEBERHANA_HOME = `home`: секреты, которые закрывает песочница claude/claude-api/agy и
 * профиль прав codex, ищутся в той же папке, где их хранит сервис, а не в SHEBERHANA_HOME окружения процесса.
 *
 * Граница защиты: Seatbelt (только macOS) закрывает прямое чтение файлов секретов из SECRET_FILES агентом и его
 * потомками; прокси claude-api убирает ключ из окружения агента. Процесс, запущенный через launchd копией системной
 * программы, песочницу не наследует и секреты читает — полная изоляция в отдельной задаче (README, «Песочница
 * агентов»). Без sandbox-exec claude, claude-api и agy не запускаются, кроме явного SHEBERHANA_ALLOW_UNSANDBOXED=1.
 * Codex в sandbox-exec не оборачивается (вложенный Seatbelt падает): секреты его командам закрывает собственная
 * песочница codex по профилю прав из аргументов (`codexArgs`); SHEBERHANA_ALLOW_UNSANDBOXED на codex не влияет.
 */
export function createEngines(home: string, { env = process.env, sandboxExec, userHome }: EngineOptions = {}): Record<string, EngineAdapter> {
  const e: NodeJS.ProcessEnv = { ...env, SHEBERHANA_HOME: home };
  return withModelLists({
    claude: createClaudeAdapter({ env: e, sandboxExec }),
    "claude-api": createClaudeApiAdapter({ env: e, keyFile: path.join(home, "anthropic-key"), sandboxExec }),
    codex: createCodexAdapter({ env: e, home: userHome }),
    antigravity: createAntigravityAdapter({ env: e, sandboxExec }),
    qwen: createQwenAdapter({ env: e, sandboxExec }),
  }, e);
}

/** Источники лимитов аккаунтов из accounts.json (кроме default): Claude — свой /usage с токеном аккаунта, Codex — своя папка журналов. */
export function accountPlanSources(home: string, userHome: string): PlanAccountSource[] {
  const labels = new Map(loadAccountsConfig(home).map((a) => [`${a.engine}\0${a.id}`, a.label]));
  const out: PlanAccountSource[] = [];
  for (const ref of [...engineAccountOrder(home, "claude"), ...engineAccountOrder(home, "codex")]) {
    if (ref.account_id === DEFAULT_ACCOUNT_ID) continue;
    const label = labels.get(`${ref.engine}\0${ref.account_id}`) ?? ref.account_id;
    if (ref.engine === "claude") out.push({ engine: "claude", account_id: ref.account_id, label, claude: execClaudeUsageFor(home, ref, userHome) });
    else out.push({ engine: "codex", account_id: ref.account_id, label, codexHomes: [resolveAccountPaths(home, ref, userHome).state] });
  }
  return out;
}

export interface StartOptions {
  port: number;
  home: string;
  logger?: boolean;
  /** Фоновые процессы из jobs/: true — все, список — только эти имена файлов; по умолчанию — никакие. */
  jobs?: boolean | string[];
  /** То же, что jobs: ["backup"] (прежний флаг). */
  backup?: boolean;
  /** То же, что jobs: ["reconcile"] (прежний флаг). */
  reconcile?: boolean;
}

export async function start(
  { port, home, logger, jobs, backup, reconcile }: StartOptions,
): Promise<{ app: FastifyInstance; url: string; recovered: RestartReport }> {
  ensureHome(home);
  const db = openDb(path.join(home, "sheberhana.db"), { backupDir: backupDir(home) });
  const running: JobHandle[] = [];
  const token = loadOrCreateToken(home);
  // до приёма запросов и до исполнителей: задачи прошлого процесса возвращаются, его движки снимаются
  const bus = new EventBus();
  const recovered = await recoverAfterRestart({ db, board: createBoard({ db, bus }) });
  // проверка входа (кэш лимитов) → отказ движка kind auth в базе; без источника auth кэш ничего не присылает
  const stopAuthGate = onPlanRefreshed((raw) => {
    for (const [engine, res] of Object.entries(raw.auth ?? {})) applyAuthProbe(db, engine, DEFAULT_ACCOUNT_ID, res, new Date(raw.at));
  });
  const webDist = webDistDir();
  const app = buildApp({
    db,
    token,
    bus,
    version: readVersion(),
    engines: createEngines(home),
    // допуск исполнителей по памяти и процессору этой машины
    machine: osProbe,
    logsDir: path.join(home, "logs"),
    plansDir: path.join(home, "plans"),
    filesDir: path.join(home, "files"),
    backup: {
      localDir: backupDir(home),
      keyFile: path.join(home, "backup-key"),
      gitDir: path.join(home, "offsite", "git"),
    },
    // токен бота — файл 0600 рядом с локальным токеном; ссылки ведут на сайт — по умолчанию его раздаёт сам сервис
    telegram: {
      tokenFile: path.join(home, "telegram-token"),
      siteUrl: process.env.SHEBERHANA_SITE_URL ?? `http://127.0.0.1:${port}`,
    },
    // оценка сложности моделью Jev — ключ TypeSafe в файле 0600; нет файла — только формула
    jev: { keyFile: path.join(home, "typesafe-key") },
    webDist,
    // ключи VAPID для web push на телефон — файл 0600 рядом с токеном, создаётся при первом запуске
    push: { vapidFile: path.join(home, "vapid.json") },
    // расписание автоматизаций — вместе с фоновыми процессами (jobs: true или "automations" в списке)
    automationsSchedule: jobs === true || (Array.isArray(jobs) && jobs.includes("automations")),
    // код входа с телефона в адресе /pair/<код> — секрет, в лог идёт без него
    logger: logger ? { serializers: { req: (r) => ({ method: r.method, url: redactPairUrl(r.url) }) } } : false,
    afterClose: () => {
      stopAuthGate();
      for (const job of running.splice(0)) job.stop();
      db.close();
    },
  });
  const url = await app.listen({ host: "127.0.0.1", port });
  // фоновые процессы — после приёма запросов, все из папки jobs/ по имени файла
  const wanted = (name: string): boolean =>
    jobs === true || (Array.isArray(jobs) && jobs.includes(name)) || (name === "backup" && backup === true) || (name === "reconcile" && reconcile === true);
  const ctx: JobContext = {
    db,
    home,
    logError: (message, err) => {
      app.log.error({ err }, message);
      if (!logger) console.error(`sheberhana: ${message}: ${String(err)}`);
    },
  };
  for (const { name, mod } of loadJobs()) if (wanted(name)) running.push(mod.start(ctx));
  return { app, url, recovered };
}

if (import.meta.main) {
  const home = sheberhanaHome();
  // только у рабочего сервиса (не в тестах start()): лимиты подписок провайдеров: claude /usage в своей папке, журналы codex (владельца и исполнителя), agy /usage, вход qwen
  configurePlanUsage({
    claude: execClaudeUsage(home),
    // прежние две папки Codex — только группа default; остальные аккаунты читаются каждый из своей папки
    codexHomes: [path.join(os.homedir(), ".codex"), codexHomeDir(os.homedir())],
    accounts: () => accountPlanSources(home, os.homedir()),
    agy: execAgyUsage(),
    qwen: execQwenModels(),
    auth: (engine) => probeEngineAuth(engine),
  });
  const { app, url, recovered } = await start({ port: Number(process.env.SHEBERHANA_PORT ?? 4310), home, logger: true, jobs: true });
  if (recovered.killed.length + recovered.interrupted.length + recovered.released.length > 0) {
    console.log(
      `sheberhana: после перезапуска — снято процессов: ${recovered.killed.length}, запусков прервано: ${recovered.interrupted.length}, задач возвращено: ${recovered.released.length}`,
    );
  }
  console.log(`sheberhana: ${url}`);
  // версии CLI движков: probe сейчас и раз в 30 минут (только рабочий сервис, не тесты start())
  startCliVersionCache(createEngines(home));
  const dist = webDistDir();
  if (hasSite(dist)) console.log(`сайт: ${url}`);
  else console.log(`сайт не собран (${dist}): npm run build в app/ или npm run dev — http://127.0.0.1:4311`);
  console.log(`токен: ${path.join(home, "token")}`);
  const stop = () => {
    // caffeinate и сам выйдет вслед за сервисом (-w), но гасим сразу: компьютер может засыпать
    const exit = (code: number) => {
      keepAwake.shutdown();
      process.exit(code);
    };
    app.close().then(() => exit(0), () => exit(1));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
