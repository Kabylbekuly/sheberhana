import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import type { FastifyInstance, FastifyServerOptions } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { ApiError } from "@sheberhana/shared";
import { SESSION_COOKIE, checkAuthCookie, checkAuthHeader, isOwnOrigin, isTailnetOrigin, localPort, phoneAllowed, readCookie } from "../token.ts";
import { setAuditMeta } from "../core/audit.ts";
import { nowSecond } from "../core/time.ts";
import { touchPairSession } from "../db/pair.ts";
import { PHONE_ACTOR, createPairing, pairSessionCutoff, registerPair } from "./pair.ts";
import { registerPush } from "./push.ts";
import { createPushChannel, loadOrCreateVapidKeys } from "../notify/push.ts";
import type { PushSend } from "../notify/push.ts";
import { isSitePath, sendSite } from "./site.ts";
import { EventBus } from "../core/bus.ts";
import { createBoard } from "../core/board.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { createMergeQueue } from "../runner/merge-queue.ts";
import { createLauncher } from "../runner/launch.ts";
import { createAutoStart } from "../runner/autostart.ts";
import { createPool } from "../runner/pool.ts";
import type { MachineProbe } from "../runner/capacity.ts";
import { createExamRunner } from "../routing/exam.ts";
import { createJevClient, createJevEstimator } from "../routing/jev.ts";
import type { JevClient, JevEstimator, JevOptions } from "../routing/jev.ts";
import { createSwarm } from "../runner/swarm.ts";
import { registerAuditHooks } from "./audit.ts";
import { registerErrorHandler } from "./errors.ts";
import { createPlanner } from "../planning/planner.ts";
import { createOrchestraRunner } from "../orchestra/rounds.ts";
import { createOrchestraResult } from "../orchestra/result.ts";
import { createOrchestraCurator } from "../orchestra/curator.ts";
import { createOrchestraReporter } from "../orchestra/report.ts";
import type { BackupPaths } from "./backup.ts";
import { loadDir } from "./autoload.ts";
import type { ApiContext, ApiModule } from "./context.ts";
import { mcpPrincipal, registerMcp } from "../mcp/http.ts";
import { createNotifier } from "../notify/notifier.ts";
import { createTelegramChannel } from "../notify/telegram.ts";
import type { TelegramChannel, TelegramRoomHook } from "../notify/telegram.ts";
import { createAutomations, poolActions } from "../core/automations.ts";
import { createScheduler } from "../runner/scheduler.ts";
import { authenticateUser, registerUserGuard } from "../auth/guard.ts";
import { withLoginCommand } from "../rooms/telegram-login.ts";
import { traceDb } from "../stall/probe.ts";
import { registerSlowLog } from "./slow-log.ts";

export interface BuildAppOptions {
  db: DatabaseSync;
  token: string;
  version: string;
  logger?: FastifyServerOptions["logger"];
  bus?: EventBus;
  engines?: Record<string, EngineAdapter>;
  pollMs?: number;
  /** Папка логов запусков (`<SHEBERHANA_HOME>/logs`); нет — логи запусков не пишутся. */
  logsDir?: string;
  /** Папка планов (`<SHEBERHANA_HOME>/plans`); нет — планирование не настроено. */
  plansDir?: string;
  /** Папка вложений задач (`<SHEBERHANA_HOME>/files`); нет — вложения не настроены. */
  filesDir?: string;
  /** Резервные копии: папка суточных копий, ключ шифрования, рабочая папка git-копии. */
  backup?: BackupPaths;
  /** Канал Telegram: файл токена бота (`<SHEBERHANA_HOME>/telegram-token`), адрес сайта для ссылок; нет — канал выключен. */
  telegram?: TelegramOptions;
  /** Папка собранного сайта (`app/web/dist`); нет или нет в ней index.html — на страницах сайта 503 с подсказкой. */
  webDist?: string;
  /** Вход с телефона по QR: подмены имени tailnet и часов (тесты); по умолчанию — `tailscale status --json`. */
  phone?: PhoneOptions;
  /** Web push: файл ключей VAPID (`<SHEBERHANA_HOME>/vapid.json`, 0600, создаётся при первом запуске); нет — push выключен. */
  push?: PushOptions;
  /** Оценка сложности моделью Jev: файл ключа TypeSafe (`<SHEBERHANA_HOME>/typesafe-key`); нет — только формула. */
  jev?: JevOptions | JevClient | JevEstimator;
  /** Расписание автоматизаций (cron) раз в минуту; по умолчанию выключено — включает main.ts. */
  automationsSchedule?: boolean;
  afterClose?: () => void;
  /** Показания машины для допуска исполнителей по памяти и процессору; нет — допуск не проверяется (тесты). */
  machine?: MachineProbe;
}

export interface PhoneOptions {
  tailscaleName?: () => Promise<string | null>;
  now?: () => number;
}

export interface PushOptions {
  vapidFile: string;
  /** `sub` в подписи VAPID. */
  subject?: string;
  /** Подмена отправки в службу push (тесты). */
  send?: PushSend;
}

export interface TelegramOptions {
  tokenFile: string;
  siteUrl?: string;
  /** Подмена `fetch` (тесты). */
  fetch?: typeof fetch;
  pollTimeoutSec?: number;
  retryMs?: number;
}

export function buildApp(
  { db, token, version, logger, bus: givenBus, engines = {}, pollMs = 20000, logsDir, plansDir, filesDir, backup, telegram: tgOpts, webDist, phone, push: pushOpts, jev: jevOpts, automationsSchedule, afterClose, machine }: BuildAppOptions,
): FastifyInstance {
  const app = Fastify({ logger: withLoginRedacted(logger) ?? false });
  const bus = givenBus ?? new EventBus();
  const audit = registerAuditHooks(app, { db, token, bus });
  // Jev: клиент для всех мест (Telegram, исполнитель, линзы, уведомления) и оценка сложности поверх него.
  // Функция вместо настроек — только оценка сложности (тесты).
  const jevClient: JevClient | undefined =
    typeof jevOpts === "function" || !jevOpts
      ? undefined
      : "ask" in jevOpts
        ? jevOpts
        : createJevClient({ ...jevOpts, onError: (message, err) => app.log.warn({ err }, message) });
  const jev: JevEstimator | undefined = typeof jevOpts === "function" ? jevOpts : jevClient ? createJevEstimator(jevClient) : undefined;
  const board = createBoard({ db, bus, jev });
  const mergeQueue = createMergeQueue({ db, board });
  const pool = createPool({
    db,
    board,
    bus,
    mergeQueue,
    engines,
    pollMs,
    ...(logsDir ? { logsDir } : {}),
    ...(filesDir ? { filesDir } : {}),
    ...(machine ? { machine } : {}),
    jev: jevClient,
  });

  const autoStart = createAutoStart({ db, bus, board, pool });
  // экзамены моделей: общий предел на машину — живые исполнители пула плюс идущая задача экзамена
  const exams = createExamRunner({
    db,
    engines,
    pollMs,
    liveRunners: () => pool.listAll().filter((r) => r.alive).length,
    log: (line) => app.log.info(line),
  });
  exams.resume();
  const launcher = createLauncher({ db, board, bus, pool, pollMs, busy: () => exams.busy() });
  launcher.resume();
  const swarm = createSwarm({ db, board, bus, pool, pollMs });
  swarm.resume();

  const planner = plansDir
    ? createPlanner({ db, board, bus, engines, plansDir, ...(logsDir ? { logsDir } : {}) })
    : undefined;

  // раунды чата оркестра: нужны папка планов и хотя бы один движок; итог чата собирает планировщик
  const hasRunner = plansDir !== undefined && Object.keys(engines).length > 0;
  const orchestraResult =
    planner && plansDir && hasRunner ? createOrchestraResult({ db, bus, planner, plansDir }) : undefined;
  const orchestraRunner =
    plansDir && hasRunner
      ? createOrchestraRunner({
          db,
          bus,
          engines,
          plansDir,
          ...(logsDir ? { logsDir } : {}),
          ...(orchestraResult ? { onSummary: (id: number) => void orchestraResult.start(id) } : {}),
        })
      : undefined;
  orchestraRunner?.resumeAll();
  // куратор роя: вопросы исполнителей из hold — в чат оркестра, ответы — в журнал задачи
  const orchestraCurator =
    plansDir && hasRunner
      ? createOrchestraCurator({
          db,
          bus,
          board,
          engines,
          plansDir,
          ...(logsDir ? { logsDir } : {}),
          ...(planner ? { planDir: planner.planDir } : {}),
        })
      : undefined;
  orchestraCurator?.resume();
  // отчёт роя: главная задача оркестра закрылась → отчёт и done; после перезапуска — догнать
  const orchestraReporter = createOrchestraReporter({ db, bus });
  orchestraReporter.resume();
  // лента уведомлений: подписчик шины → запись в базу, каналы и событие сокета `notification`
  const notifier = createNotifier({ db, bus, listRunners: (pid) => pool.list(pid), jev: jevClient });
  // канал Telegram: отправка через реестр каналов; опрос при старте — только если токен и чат уже настроены
  const telegram = tgOpts
    ? createTelegramChannel({
        db,
        board,
        jev: jevClient,
        tokenFile: tgOpts.tokenFile,
        listRunners: (pid) => pool.list(pid),
        // кнопки «★5/★4 · Влить» под сообщением о готовой задаче — через общую очередь слияния
        merge: (pid, id) => mergeQueue.mergeOne(pid, id),
        log: (msg) => app.log.warn(msg),
        ...(tgOpts.siteUrl !== undefined ? { siteUrl: tgOpts.siteUrl } : {}),
        ...(tgOpts.fetch ? { fetch: tgOpts.fetch } : {}),
        ...(tgOpts.pollTimeoutSec !== undefined ? { pollTimeoutSec: tgOpts.pollTimeoutSec } : {}),
        ...(tgOpts.retryMs !== undefined ? { retryMs: tgOpts.retryMs } : {}),
      })
    : undefined;
  const unregisterTelegram = telegram ? notifier.channels.register(telegram.sink) : undefined;
  // `/login` в личке бота — ссылка входа человеку (SPR-46-SERVER-USER_LOGIN): обёртка над любым обработчиком
  // чатов проекта, который поставит модуль api/ (rooms-telegram.ts), — через ctx.telegram ниже
  const loginDeps = { db, ...(tgOpts?.siteUrl !== undefined ? { siteUrl: tgOpts.siteUrl } : {}), log: (m: string) => app.log.warn(m) };
  telegram?.setRoomHook(withLoginCommand(null, { ...loginDeps, api: telegram }));
  if (telegram?.status().paired) telegram.start();
  // канал web push: то же, что в браузер/Telegram, — во все подписки телефонов
  // push необязателен: не вышло прочитать или создать ключи — сервис стартует без него (/api/push/* — 503)
  let vapid: ReturnType<typeof loadOrCreateVapidKeys> | undefined;
  if (pushOpts) {
    try {
      vapid = loadOrCreateVapidKeys(pushOpts.vapidFile, (msg) => app.log.warn(msg));
    } catch (err) {
      app.log.error({ err }, "push: ключи VAPID недоступны, web push выключен");
    }
  }
  const pushChannel = vapid
    ? createPushChannel({
        db,
        keys: vapid,
        log: (msg) => app.log.warn(msg),
        ...(pushOpts?.subject !== undefined ? { subject: pushOpts.subject } : {}),
        ...(pushOpts?.send ? { send: pushOpts.send } : {}),
      })
    : undefined;
  const unregisterPush = pushChannel ? notifier.channels.register(pushChannel.sink) : undefined;
  const pairing = createPairing(phone?.now ? { now: phone.now } : {});
  const phoneNow = phone?.now ?? (() => Date.now());

  // автоматизации «когда → то»: подписка на шину; исполнитель роли — через пул, разрез задачи — быстрой задачей техлида
  const automations = createAutomations({
    db,
    bus,
    board,
    actions: poolActions({ db, pool, ...(planner ? { planner } : {}) }),
  });
  const scheduler = automationsSchedule ? createScheduler({ tick: (d) => automations.tick(d) }) : undefined;

  traceDb(db);
  registerSlowLog(app, { db, runners: () => pool.listAll() });

  app.addHook("onRequest", async (req, reply) => {
    // /api/events проверяет токен сам (заголовок или ?token=)
    if (req.url.split("?")[0] === "/api/events") return;
    // страницы и файлы сайта — без токена; токен браузеру ставит кука при выдаче index.html
    if (isSitePath(req.method, req.url)) return;
    if (checkAuthHeader(req.headers.authorization, token)) return;
    // кука сайта годится для /api, но не для /mcp, и только со своей страницы (Host и Origin)
    const path = req.url.split("?")[0]!;
    // личный ключ MCP действует только на /mcp: к /api, в том числе /api/mcp-keys, — лишь токен владельца
    if (path === "/mcp" && mcpPrincipal(db, req.headers.authorization, token)) return;
    if ((path === "/api" || path.startsWith("/api/")) && checkAuthCookie(req.headers.cookie, token)) {
      if (isOwnOrigin(req.headers, localPort(req.socket))) return;
      const body: ApiError = { error: "forbidden", message: "запрос не со страницы sheberhana" };
      return reply.code(403).send(body);
    }
    // кука входа с телефона: /api через tailscale serve (Host *.ts.net) или со своего адреса; актор — owner@phone
    const session = readCookie(req.headers.cookie, SESSION_COOKIE);
    if ((path === "/api" || path.startsWith("/api/")) && session) {
      if (isTailnetOrigin(req.headers) || isOwnOrigin(req.headers, localPort(req.socket))) {
        const t = phoneNow();
        if (touchPairSession(db, session, nowSecond(new Date(t)), pairSessionCutoff(t))) {
          // права телефона уже, чем у токена: чтение и работа с задачами, без настроек, токенов и файлов машины
          if (!phoneAllowed(req.method, path)) {
            const body: ApiError = { error: "forbidden", message: "с телефона недоступно: откройте sheberhana на компьютере" };
            return reply.code(403).send(body);
          }
          setAuditMeta(req, { actor: PHONE_ACTOR });
          return;
        }
      } else {
        const body: ApiError = { error: "forbidden", message: "запрос не со страницы sheberhana" };
        return reply.code(403).send(body);
      }
    }
    // кука входа человека (ссылка из Telegram): права по списку auth/permissions.ts, актор — user:<id>
    const asUser = authenticateUser(req, reply, { db, now: phoneNow });
    if (asUser === "allowed") return;
    if (asUser === "denied") return reply;
    const body: ApiError = { error: "unauthorized", message: "нужен локальный токен" };
    return reply.code(401).send(body);
  });

  // порядок хуков onClose зависит от Fastify, поэтому всё в одном: пул, затем afterClose (закрытие базы)
  app.addHook("onClose", async () => {
    // планировщик — до пула, иначе он запустит новых исполнителей во время остановки; день в базе остаётся running
    launcher.dispose();
    swarm.dispose();
    autoStart.dispose();
    await exams.stopAll();
    scheduler?.stop();
    automations.dispose();
    await automations.idle();
    await orchestraRunner?.stopAll();
    orchestraCurator?.dispose();
    await orchestraCurator?.idle();
    orchestraReporter.dispose();
    orchestraResult?.dispose();
    notifier.dispose();
    unregisterTelegram?.();
    unregisterPush?.();
    await telegram?.stop();
    await pool.stopAll();
    await planner?.stopAll();
    audit.dispose();
    afterClose?.();
  });

  app.setNotFoundHandler((req, reply) => {
    if (isSitePath(req.method, req.url)) return sendSite(req, reply, { dir: webDist, token });
    const body: ApiError = { error: "not_found", message: "нет такого пути" };
    reply.code(404).send(body);
  });

  // люди со входом: подпись who, свои проекты без путей машины, отзыв сессий отключённого
  registerUserGuard(app, { db, now: phoneNow });
  // обработчик ошибок — до маршрутов: Fastify запоминает его при регистрации маршрута
  registerErrorHandler(app);
  const mcpApp = audit.mcpApp(app);
  const ctx: ApiContext = {
    db,
    bus,
    token,
    version,
    engines,
    board,
    pool,
    mergeQueue,
    autoStart,
    launcher,
    swarm,
    planner,
    orchestraRunner,
    orchestraResult,
    telegram: telegram ? withLoginHook(telegram, (hook) => withLoginCommand(hook, { ...loginDeps, api: telegram })) : undefined,
    logsDir,
    plansDir,
    filesDir,
    backup,
    exams,
    jev,
    mcpApp,
    machine,
  };
  // маршруты: каждый файл api/*.ts с экспортом register — сам, по имени файла; новый маршрут = новый файл
  for (const { mod } of loadApiModules()) mod.register(app, ctx);
  // вход с телефона и web push — со своими подменами, поэтому не через автоподключение
  registerPair(app, {
    db,
    pairing,
    now: phoneNow,
    ...(phone?.tailscaleName ? { tailscaleName: phone.tailscaleName } : {}),
  });
  registerPush(app, { db, keys: vapid });
  registerMcp(mcpApp, { token, version, db, bus });
  return app;
}

/** Канал Telegram, у которого любой обработчик чатов проекта получает поверх себя команду `/login`. */
function withLoginHook(
  channel: TelegramChannel,
  wrap: (hook: TelegramRoomHook | null) => TelegramRoomHook,
): TelegramChannel {
  return new Proxy(channel, {
    get(obj, prop) {
      if (prop === "setRoomHook") return (hook: TelegramRoomHook | null) => obj.setRoomHook(wrap(hook));
      const value = Reflect.get(obj, prop, obj);
      return typeof value === "function" ? value.bind(obj) : value;
    },
  });
}

/** Код из `/login/<код>` — рабочий вход, пока не истёк: в лог запроса не пишется (как `/pair/<код>` в main.ts). */
export function redactLoginUrl(url: string): string {
  return url.replace(/^\/login\/[^?#]*/, "/login/***");
}

function withLoginRedacted(logger: FastifyServerOptions["logger"]): FastifyServerOptions["logger"] {
  if (!logger) return logger;
  const base = typeof logger === "object" ? logger : {};
  const prev = (base as { serializers?: Record<string, (v: never) => unknown> }).serializers ?? {};
  const prevReq = prev.req as ((r: { method: string; url: string }) => unknown) | undefined;
  return {
    ...base,
    serializers: {
      ...prev,
      req: (r: { method: string; url: string }) => {
        const out = prevReq ? prevReq(r) : { method: r.method, url: r.url };
        if (out && typeof out === "object" && typeof (out as { url?: unknown }).url === "string") {
          return { ...(out as object), url: redactLoginUrl((out as { url: string }).url) };
        }
        return out;
      },
    },
  } as FastifyServerOptions["logger"];
}

/** Папка модулей маршрутов — эта же папка api/. */
export const API_DIR = fileURLToPath(new URL(".", import.meta.url));

/** Модули маршрутов папки (по имени файла); вспомогательные файлы без `register` пропускаются. */
export function loadApiModules(dir: string = API_DIR) {
  return loadDir<ApiModule>(dir, "register").filter(({ mod }) => typeof mod.register === "function");
}
