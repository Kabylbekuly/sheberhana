import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_MAX_RUNNERS } from "@sheberhana/shared";
import type { ServerEvent, Task } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { isFreeScope, takeBlocker } from "../core/rules.ts";
import { budgetOver } from "../core/budget.ts";
import { nowSecond } from "../core/time.ts";
import { autoplayLapsed, expireProject } from "../autoplay/service.ts";
import { engineFaulty } from "../db/engine-faults.ts";
import { getFuse } from "../db/fuse.ts";
import { getProject, listProjects } from "../db/projects.ts";
import { activeLimitHits } from "../db/quota.ts";
import { usageSince } from "../db/runs.ts";
import { getTask, listTasks } from "../db/tasks.ts";
import { onEngineFree } from "./capacity.ts";
import { createFuse, fuseWaitReason } from "./fuse.ts";
import type { Pool } from "./pool.ts";
import { startableEngine } from "./worker-claim.ts";
import type { EngineSource } from "./worker-claim.ts";

// «Сразу запускать исполнителя» (настройка проекта auto_start) и запуск исполнителя на одну задачу.
// Оба пути берут задачу по тем же правилам, что обычный исполнитель: takeBlocker, пустой scope — нельзя,
// предел исполнителей проекта — max_runners.

/** Запись журнала, когда задача с пустым scope стала new при включённом auto_start. */
export const AUTO_START_EMPTY_SCOPE = "не запущена: пустой scope — заполните scope, исполнитель возьмёт задачу";

/** Виды событий журнала, после которых задача становится new: создана, снята с черновика, снята с паузы. */
const TRIGGER_KINDS = new Set(["created", "ready", "resume"]);

/** Причины выхода исполнителя, после которых автоплей не перезапускает: иначе цикл «родился — вышел». */
const STOP_REASONS = ["остановлен", "потолок", "лимит движка", "ОШИБКА"];

/** Префикс имени исполнителей, запущенных сервисом по задаче (не день и не рой). */
const PREFIX = "auto";

/** Движок по умолчанию исполнителей автоплея (pool.startOnly). */
const AUTO_ENGINE = "claude";

export interface AutoStartDeps {
  db: DatabaseSync;
  bus: EventBus;
  board: Pick<Board, "note" | "resume">;
  pool: Pick<Pool, "startOnly" | "list" | "onKick"> & Partial<Pick<Pool, "admit" | "installed" | "probeEngine">>;
  /** Через сколько повторить запуск, если допуск по памяти/процессору отказал, мс; по умолчанию минута. */
  retryMs?: number;
  /** Часы; по умолчанию текущее время (тесты подменяют, чтобы проверять срок автоплея). */
  now?: () => Date;
}

/** Повтор автозапуска после отказа в допуске. */
const RETRY_MS = 60_000;

/** Причина, почему исполнитель на задачу сейчас не запускается; null — можно. */
export function startBlocker(task: Task, all: Task[], max: number, live: number): string | null {
  const why = takeBlocker(task, all);
  if (why) return why;
  if (isFreeScope(task.scope)) return `${task.id}: пустой scope — сначала заполните scope`;
  if (live >= max) {
    return `${task.id}: исполнителей уже ${live} из ${max} (max_runners) — дождитесь, пока кто-то освободится, или поднимите предел`;
  }
  return null;
}

/**
 * Движки глазами автоплея (исполнитель по умолчанию — claude): те же сведения, что у исполнителя — агенты
 * непоставленных и лимитных движков задачу не делают запускаемой. «Установлен» — проба engineInstalled пула;
 * ещё не пробовали — пока не установлен, движок попадает в `unprobed`.
 */
export function autoEngineSource(
  db: DatabaseSync,
  pool: Partial<Pick<Pool, "installed">>,
  projectId: number,
  unprobed: Set<string> = new Set(),
): EngineSource {
  const hits = activeLimitHits(db);
  return {
    db,
    pid: projectId,
    runnerEngine: AUTO_ENGINE,
    installed: (e) => {
      if (!pool.installed) return true;
      const ok = pool.installed(e);
      if (ok === undefined) unprobed.add(e);
      return ok ?? false;
    },
    limitUntil: (e) => hits.find((h) => h.engine === e)?.until,
  };
}

export function createAutoStart(deps: AutoStartDeps) {
  const { db, bus, board, pool } = deps;
  const now = deps.now ?? (() => new Date());

  function liveOf(projectId: number) {
    return pool.list(projectId).filter((r) => r.alive);
  }

  /** Запуск исполнителя на одну задачу (POST …/tasks/:id/start). Нельзя — BoardError conflict с причиной. */
  function startTask(projectId: number, id: string): { runner: string } {
    const project = getProject(db, projectId);
    if (!project) throw new BoardError("not_found", `Проект ${projectId} не найден`);
    const task = getTask(db, projectId, id);
    if (!task) throw new BoardError("not_found", `${id} не найдена`);
    const why = startBlocker(task, listTasks(db, projectId), project.max_runners ?? DEFAULT_MAX_RUNNERS, liveOf(projectId).length);
    if (why) throw new BoardError("conflict", why);
    // исполнитель всё равно ждал бы предохранитель: отказ сразу и с причиной
    const fused = fuseWaitReason(db, projectId);
    if (fused) throw new BoardError("conflict", `${id}: исполнитель не запущен — ${fused}. Исправьте причину и нажмите «Продолжить» в «Ждёт меня»`);
    const machine = pool.admit?.() ?? null;
    if (machine) throw new BoardError("conflict", `${id}: исполнитель не запущен — ${machine}`);
    const r = pool.startOnly(projectId, { only: (t) => t.id === id, prefix: PREFIX });
    return { runner: r.name };
  }

  /**
   * Автоплей: держать проект в работе. При auto_start и не архивном проекте запускает
   * min(доступные − свободные живые, max_runners − живые) исполнителей (не меньше 0).
   * Не запускает при достигнутом дневном потолке расхода проекта (default_budget_usd) — иначе исполнители
   * рождались бы и сразу выходили. `exiting` — исполнитель, который только что завершился: живым не считаем.
   * Возвращает, сколько запущено.
   */
  function kick(projectId: number, exiting?: string): number {
    const project = getProject(db, projectId);
    if (!project || !project.auto_start || project.archived) return 0;
    // срок автоплея вышел (в том числе пока служба стояла): исполнителя не запускаем, автоплей выключаем
    if (autoplayLapsed(db, projectId, now())) {
      try {
        expireProject(db, projectId, now());
      } catch (err) {
        // срок остаётся в базе: следующий проход таймера или kick повторит выключение
        console.error(`автоплей: не удалось выключить проект ${projectId} по сроку: ${err instanceof Error ? err.message : String(err)}`);
      }
      return 0;
    }
    // предохранитель: очередь стоит до решения владельца
    if (getFuse(db, projectId)) return 0;
    const all = listTasks(db, projectId);
    // только запускаемые сейчас: задача, чьи движки все заняты (engine_concurrency), исполнителя не поднимает
    const unprobed = new Set<string>();
    const src = autoEngineSource(db, pool, projectId, unprobed);
    // движок, помеченный сбойным (предохранитель движка), задачу запускаемой не делает
    const available = all.filter((t) => {
      if (t.status !== "new" || isFreeScope(t.scope) || takeBlocker(t, all) !== null) return false;
      const engine = startableEngine(src, t);
      return engine !== null && !engineFaulty(db, engine);
    }).length;
    if (unprobed.size > 0 && pool.probeEngine) afterProbe(projectId, [...unprobed]);
    if (available === 0) return 0;
    const runners = liveOf(projectId).filter((r) => r.name !== exiting);
    const idle = runners.filter((r) => r.task_id === null).length;
    const n = Math.max(0, Math.min(available - idle, (project.max_runners ?? DEFAULT_MAX_RUNNERS) - runners.length));
    if (n === 0) return 0;
    if (project.default_budget_usd !== undefined && project.default_budget_usd > 0) {
      const since = `${nowSecond().slice(0, 10)} 00:00:00`;
      if (budgetOver(usageSince(db, since, projectId), { usd: project.default_budget_usd }, since)) return 0;
    }
    // допуск по памяти и процессору — перед каждым; отказ — остальных не запускаем, повтор через минуту
    let started = 0;
    for (; started < n; started++) {
      if (pool.admit?.()) {
        scheduleRetry();
        break;
      }
      pool.startOnly(projectId, { only: (t) => !isFreeScope(t.scope), prefix: PREFIX });
    }
    return started;
  }

  let retry: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  /** После проб движков — проверить очередь проекта заново (ответ проб уже в кэше пула, повтора проб нет). */
  function afterProbe(projectId: number, engines: string[]): void {
    void Promise.all(engines.map((e) => pool.probeEngine!(e))).then(() => {
      if (disposed) return;
      try {
        kick(projectId);
      } catch (err) {
        console.error(`автоплей: запуск после пробы движков не удался: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }
  function scheduleRetry(): void {
    if (retry || disposed) return;
    retry = setTimeout(() => {
      retry = undefined;
      // исключение в таймере стало бы необработанным и уронило сервис
      try {
        kickAll();
      } catch (err) {
        console.error(`автоплей: повтор запуска не удался: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, deps.retryMs ?? RETRY_MS);
    retry.unref?.();
  }

  /** При старте сервиса: все проекты с auto_start. */
  function kickAll(): void {
    for (const p of listProjects(db)) kick(p.id);
  }

  function onEvent(ev: ServerEvent): void {
    if (ev.type === "runner.state") {
      // исполнитель вышел сам (не по остановке, не по потолку и не по ошибке) — освободилось место
      if (ev.alive || STOP_REASONS.some((s) => ev.reason?.startsWith(s))) return;
      kick(ev.project_id, ev.name);
      return;
    }
    if (ev.type !== "task.event") return;
    const kind = ev.event.kind;
    if (kind === undefined) return;
    if (kind === "merged") {
      kick(ev.project_id);
      return;
    }
    if (!TRIGGER_KINDS.has(kind)) return;
    const project = getProject(db, ev.project_id);
    if (project?.auto_start && !project.archived) {
      const task = getTask(db, ev.project_id, ev.task_id);
      if (task?.status === "new" && isFreeScope(task.scope)) {
        board.note(ev.project_id, ev.task_id, "sheber", AUTO_START_EMPTY_SCOPE, "note");
        return;
      }
    }
    kick(ev.project_id);
  }

  const unsubscribe = bus.on(onEvent);
  // предохранитель очереди: две задачи подряд упали на одном техническом сбое — стоп и один вопрос владельцу
  const fuse = createFuse({ db, bus, board, kick: (pid) => void kick(pid) });
  // PATCH проекта, включивший auto_start, зовёт pool.kickProject
  const unsubscribeKick = pool.onKick((pid) => void kick(pid));
  // освободилась сессия движка — задачи, ждавшие его, снова запускаемые; проверка — после текущего шага,
  // не внутри освобождения (оно идёт в цикле исполнителя), и одна на пачку освобождений
  let freeQueued = false;
  const unsubscribeFree = onEngineFree(() => {
    if (freeQueued || disposed) return;
    freeQueued = true;
    setImmediate(() => {
      freeQueued = false;
      if (disposed) return;
      try {
        kickAll();
      } catch (err) {
        console.error(`автоплей: запуск после освобождения движка не удался: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  });
  kickAll();

  return {
    startTask,
    kick,
    kickAll,
    /** «Продолжить» после предохранителя: снять его, снять с паузы его задачи, запустить очередь. */
    resetFuse: fuse.reset,
    dispose(): void {
      disposed = true;
      fuse.dispose();
      if (retry) clearTimeout(retry);
      retry = undefined;
      unsubscribe();
      unsubscribeKick();
      unsubscribeFree();
    },
  };
}

export type AutoStart = ReturnType<typeof createAutoStart>;
