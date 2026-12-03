import { SCREENSHOT_VIEWPORT } from "@sheberhana/shared";
import type { Attachment, Project, Task } from "@sheberhana/shared";
import { SHOT_PREFIX, removeAttachments, saveAttachment, shotName } from "../core/attachments.ts";
import { getTask } from "../db/tasks.ts";
import { branchWorktree } from "../git/worktree.ts";
import { createPreviewManager } from "./preview.ts";
import type { PreviewInfo, PreviewManager } from "./preview.ts";
import type { WorkerCtx } from "./worker-context.ts";

// Снимки экрана до/после у задач сайта: после закрытия задачи исполнителем поднимаем предпросмотр ветки задачи
// и основной ветки, снимаем страницы проекта (preview.pages) в 1280×800 в тёмной теме и кладём PNG вложениями задачи —
// их видят проверяющий (блок вложений в задании) и владелец. Любой сбой шага — запись в журнал, задача идёт дальше.

/** Предел на весь шаг: предпросмотры, браузер, снимки. */
export const SCREENSHOTS_TIMEOUT_MS = 3 * 60_000;
/** Порты предпросмотров снимков — верх общего диапазона, чтобы не мешать предпросмотрам владельца (идут снизу). */
export const SCREENSHOT_PORTS = { min: 4480, max: 4499 };
/** Сколько ждать загрузку одной страницы. */
const PAGE_TIMEOUT_MS = 30_000;
/** Пауза после загрузки: сайт дорисовывает данные из API. */
const SETTLE_MS = 800;

/** Браузер для снимков; подменяется в тестах. */
export interface ShotBrowser {
  /** PNG страницы по адресу: окно SCREENSHOT_VIEWPORT, тёмная тема. */
  shot(url: string): Promise<Buffer>;
  close(): Promise<void>;
}

/** Браузера нет (нет playwright-core или системного Chrome) — шаг пропускается с этой причиной. */
export class NoBrowser extends Error {}

export type OpenBrowser = () => Promise<ShotBrowser>;

/** Предпросмотры, которые поднимает шаг; по умолчанию — свой менеджер на SCREENSHOT_PORTS. */
export type ShotPreviews = Pick<PreviewManager, "start" | "stopAll">;

export interface ScreenshotDeps {
  openBrowser?: OpenBrowser;
  previews?: () => ShotPreviews;
  timeoutMs?: number;
  /** Где выгружена основная ветка; по умолчанию — копия git, в которой стоит main_branch. */
  mainCwd?: (project: Project) => Promise<string | null>;
}

export interface ScreenshotRequest {
  project: Project;
  task: Task;
  /** Рабочая копия ветки задачи. */
  cwd: string;
  /** Папка вложений (`<SHEBERHANA_HOME>/files`). */
  filesDir: string;
  /** Запись в журнал задачи. */
  note(text: string): void;
  log?(line: string): void;
  deps?: ScreenshotDeps;
}

export interface ScreenshotResult {
  /** Почему шаг не снимал (не сайт, нет preview, нет браузера, таймаут…); нет — снимал. */
  skipped?: string;
  saved: Attachment[];
}

/** Нужен ли шаг: задача сайта и у проекта настроен предпросмотр. */
export function wantsScreenshots(project: Pick<Project, "preview">, task: Pick<Task, "area">): boolean {
  return task.area.toUpperCase() === "WEB" && !!project.preview;
}

/** Страницы для снимков: preview.pages, иначе url_path, иначе корень; без повторов. */
export function shotPages(preview: NonNullable<Project["preview"]>): string[] {
  const list = preview.pages && preview.pages.length > 0 ? preview.pages : [preview.url_path ?? "/"];
  return [...new Set(list)];
}

/** Системный Chrome через playwright-core (без скачанных браузеров). */
export const openChrome: OpenBrowser = async () => {
  // имя модуля переменной: без пакета сервис собирается и работает, шаг просто пропускается
  const mod = "playwright-core";
  let pw: PlaywrightLike;
  try {
    pw = (await import(mod)) as PlaywrightLike;
  } catch {
    throw new NoBrowser("не установлен playwright-core");
  }
  let browser: PwBrowser;
  try {
    browser = await pw.chromium.launch({ channel: "chrome", headless: true });
  } catch (e) {
    const first = (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);
    throw new NoBrowser(`не запустился системный Chrome: ${first}`);
  }
  const context = await browser.newContext({ viewport: { ...SCREENSHOT_VIEWPORT }, colorScheme: "dark" });
  return {
    async shot(url) {
      const page = await context.newPage();
      try {
        await page.goto(url, { waitUntil: "load", timeout: PAGE_TIMEOUT_MS });
        await page.waitForTimeout(SETTLE_MS);
        return await page.screenshot({ type: "png" });
      } finally {
        await page.close().catch(() => undefined);
      }
    },
    close: () => browser.close(),
  };
};

// то малое из playwright-core, что нужно шагу: пакет необязателен, его типы не тянем
interface PwPage {
  goto(url: string, o: { waitUntil: "load"; timeout: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  screenshot(o: { type: "png" }): Promise<Buffer>;
  close(): Promise<void>;
}
interface PwBrowser {
  newContext(o: { viewport: { width: number; height: number }; colorScheme: "dark" }): Promise<{ newPage(): Promise<PwPage> }>;
  close(): Promise<void>;
}
interface PlaywrightLike {
  chromium: { launch(o: { channel: string; headless: boolean }): Promise<PwBrowser> };
}

async function defaultMainCwd(project: Project): Promise<string | null> {
  return branchWorktree(project.path, project.main_branch || "main").catch(() => null);
}

// идущие шаги по задаче: проверяющий ждёт их, чтобы взять задание уже со снимками
const inflight = new Map<string, Promise<unknown>>();
const keyOf = (pid: number, id: string) => `${pid}/${id}`;

/** Дождаться идущих снимков задачи (если идут); никогда не бросает. */
export async function waitScreenshots(pid: number, id: string): Promise<void> {
  await inflight.get(keyOf(pid, id))?.catch(() => undefined);
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Шаг исполнителя после запуска движка: задача сайта закрыта этим исполнителем (done или review)
 * и у проекта есть preview — снимки до/после вложениями задачи. Не бросает.
 */
export async function screenshotsAfterWork(ctx: WorkerCtx, id: string, wt: string): Promise<void> {
  const { db, board, pid, name, opts } = ctx;
  if (opts.screenshots === false || !opts.filesDir) return;
  const cur = getTask(db, pid, id);
  if (!cur || cur.owner !== name || (cur.status !== "done" && cur.status !== "review")) return;
  const project = ctx.fresh();
  if (!wantsScreenshots(project, cur)) return;
  await taskScreenshots({
    project,
    task: cur,
    cwd: wt,
    filesDir: opts.filesDir,
    note: (text) => {
      try {
        board.note(pid, id, "sheber", text);
      } catch {
        /* задачу успели убрать — запись не нужна */
      }
    },
    log: opts.log,
    deps: opts.screenshots ?? {},
  });
}

/**
 * Снимки до/после задачи сайта. Никогда не бросает: всё, что пошло не так, — запись в журнал и `skipped`.
 * Без preview или не для сайта — пропуск молча.
 */
export function taskScreenshots(req: ScreenshotRequest): Promise<ScreenshotResult> {
  const { project, task } = req;
  if (!wantsScreenshots(project, task)) return Promise.resolve({ skipped: "не задача сайта или нет preview", saved: [] });
  const key = keyOf(project.id, task.id);
  const run = runShots(req);
  inflight.set(key, run);
  void run.finally(() => {
    if (inflight.get(key) === run) inflight.delete(key);
  });
  return run;
}

async function runShots(req: ScreenshotRequest): Promise<ScreenshotResult> {
  const { project, task, deps = {} } = req;
  const preview = project.preview!;
  const timeoutMs = deps.timeoutMs ?? SCREENSHOTS_TIMEOUT_MS;
  // после таймаута недоделанная работа ничего не сохраняет и не пишет в журнал
  let expired = false;
  const log = (line: string) => req.log?.(`${task.id}: ${line}`);
  const note = (text: string) => {
    if (!expired) req.note(text);
  };
  const skip = (why: string): ScreenshotResult => {
    note(`снимки экрана пропущены: ${why}`);
    log(`снимки экрана пропущены: ${why}`);
    return { skipped: why, saved: [] };
  };

  const previews = (deps.previews ?? (() => createPreviewManager({ sweepMs: 0, max: 2, ports: SCREENSHOT_PORTS })))();
  let browser: ShotBrowser | undefined;
  const work = async (): Promise<ScreenshotResult> => {
    let opened: ShotBrowser;
    try {
      opened = await (deps.openBrowser ?? openChrome)();
    } catch (e) {
      return skip(e instanceof NoBrowser ? e.message : `браузер не открылся: ${errText(e)}`);
    }
    if (expired) {
      // шаг уже закрыт по таймауту: браузер, открывшийся позже, гасим сами
      await opened.close().catch(() => undefined);
      return { skipped: "таймаут", saved: [] };
    }
    browser = opened;
    const mainCwd = await (deps.mainCwd ?? defaultMainCwd)(project);
    const start = (side: string, cwd: string) =>
      previews
        .start({ key: `shots/${project.id}/${task.id}/${side}`, taskId: task.id, cwd, command: preview.command })
        .catch((e: unknown): PreviewInfo | string => errText(e));
    const [after, before] = await Promise.all([start("after", req.cwd), mainCwd ? start("before", mainCwd) : Promise.resolve(null)]);
    if (expired) {
      // предпросмотры поднялись уже после таймаута — общий finally их не застал, гасим сами
      await previews.stopAll().catch(() => undefined);
      return { skipped: "таймаут", saved: [] };
    }
    const usable = (p: PreviewInfo | string | null, what: string): PreviewInfo | null => {
      if (p === null) return null;
      if (typeof p === "string") note(`снимки «${what}» не сняты: предпросмотр не запустился — ${p}`);
      else if (p.status !== "ready") note(`снимки «${what}» не сняты: предпросмотр ${p.status}${p.error ? ` — ${p.error}` : ""}`);
      else return p;
      return null;
    };
    const a = usable(after, "после");
    const b = usable(before, "до");
    if (!mainCwd) note(`снимки «до» не сняты: основная ветка ${project.main_branch} нигде не выгружена`);
    if (!a && !b) return skip("ни один предпросмотр не поднялся");

    // прошлые снимки (задачу вернули и закрыли снова) заменяются новыми целиком
    await removeAttachments(req.filesDir, project.id, task.id, SHOT_PREFIX);
    const saved: Attachment[] = [];
    const failed: string[] = [];
    const pages = shotPages(preview);
    for (const [i, page] of pages.entries()) {
      for (const [side, p] of [["before", b], ["after", a]] as const) {
        if (!p) continue;
        const url = `http://127.0.0.1:${p.port}${page}`;
        try {
          const png = await opened.shot(url);
          if (expired) return { skipped: "таймаут", saved };
          saved.push(await saveAttachment(req.filesDir, project.id, task.id, shotName(i + 1, page, side), png));
        } catch (e) {
          failed.push(`${page} (${side === "before" ? "до" : "после"}): ${errText(e).split("\n")[0]}`);
        }
      }
    }
    const text =
      `снимки экрана до/после: ${saved.length} файлов по ${pages.length} стр.` +
      (failed.length > 0 ? `; не сняты: ${failed.slice(0, 5).join("; ")}` : "");
    note(text);
    log(text);
    return { saved };
  };

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<ScreenshotResult>((resolve) => {
    timer = setTimeout(() => {
      const r = skip(`не уложились в ${Math.round(timeoutMs / 1000)} с`);
      expired = true;
      resolve(r);
    }, timeoutMs);
  });
  try {
    return await Promise.race([work().catch((e: unknown) => skip(`сбой: ${errText(e)}`)), timeout]);
  } finally {
    clearTimeout(timer);
    // предпросмотры и браузер гасятся всегда, в том числе после таймаута
    await previews.stopAll().catch(() => undefined);
    await browser?.close().catch(() => undefined);
  }
}
