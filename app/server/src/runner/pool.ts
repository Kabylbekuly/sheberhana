import type { DatabaseSync } from "node:sqlite";
import type { Runner } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { nowMinute, nowSecond } from "../core/time.ts";
import { createLensRunner } from "../core/lenses.ts";
import type { JevClient } from "../routing/jev.ts";
import { getProject } from "../db/projects.ts";
import { insertRunnerExit } from "../db/runner-exits.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { admitInput, admitNow, machineOverload } from "./capacity.ts";
import type { AdmitInput } from "./capacity.ts";
import type { MachineProbe } from "./capacity.ts";
import { waitingFullChecks } from "./check-slots.ts";
import { keepAwake as sharedKeepAwake } from "./keep-awake.ts";
import type { ClockSample, KeepAwake } from "./keep-awake.ts";
import type { MergeQueue } from "./merge-queue.ts";
import { createConflictResolver } from "./rebase.ts";
import { engineInstalled } from "./pick-agent.ts";
import { runWorker } from "./worker.ts";
import { createPrLoop } from "./pr-loop.ts";
import { TASK_FREE_WAIT_MS, busyPeer, ownerHoldNote, waitFree } from "./task-abort.ts";
import { createStarters } from "./pool-start.ts";
import type { Entry, Spawn } from "./pool-start.ts";
import { agentStates } from "./agent-state.ts";
import { createResume } from "./pool-resume.ts";
import { createMemoryPause, pauseFields, runnerPause } from "./memory-pause.ts";
import type { MemoryPauseController } from "./memory-pause.ts";

// Пул исполнителей проекта внутри процесса сервиса — перенос cmd_run, cmd_ps, cmd_stop и cmd_reap из kit/sheber.
// Вместо pid-файлов — записи в памяти и AbortController на каждого.
// Запуск исполнителей — pool-start.ts, возобновление после перезапуска — pool-resume.ts.

const LOG_LIMIT = 500;

export interface PoolDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  mergeQueue: MergeQueue;
  engines: Record<string, EngineAdapter>;
  pollMs?: number;
  /** Папка логов запусков; нет — логи запусков не пишутся. */
  logsDir?: string;
  /** Папка вложений задач; нет — исполнитель вложений не получает. */
  filesDir?: string;
  /** Удержание от сна, пока исполнитель жив; по умолчанию — общее на сервис. */
  keepAwake?: KeepAwake;
  /** Часы для поиска сна между шагами (тесты). */
  clock?: () => ClockSample;
  /** Показания машины для допуска нового исполнителя (рабочий сервис — osProbe); нет — допуск не проверяется. */
  machine?: MachineProbe;
  /** Период опроса открытых PR; по умолчанию минута. */
  prPollMs?: number;
  /** Jev: разбор выхода без закрытия и отсев ложных замечаний линз; нет — как раньше. */
  jev?: JevClient | undefined;
  /** Сколько снятие паузы ждёт ухода исполнителя с задачи, мс; по умолчанию 30 с (тесты — меньше). */
  taskFreeWaitMs?: number;
  /** Пауза по памяти (memory-pause.ts); по умолчанию — по давлению памяти из machine, нет machine — паузы нет. */
  memoryPause?: MemoryPauseController;
}

/** Сколько держится причина последнего отказа в допуске, если её никто не обновил, мс. */
const WAITING_TTL_MS = 2 * 60_000;

/** Сколько автоплей верит пробе «движок установлен», мс. */
const PROBE_TTL_MS = 5 * 60_000;

export function createPool(deps: PoolDeps) {
  const { db, board, bus, mergeQueue, engines } = deps;
  const pollMs = deps.pollMs ?? 20000;
  const awake = deps.keepAwake ?? sharedKeepAwake;
  const entries = new Map<string, Entry>();
  const states = agentStates(bus);
  const memoryPause = deps.memoryPause ?? (deps.machine ? createMemoryPause({ probe: () => deps.machine?.pressure?.() }) : undefined);
  const key = (projectId: number, name: string) => `${projectId}\0${name}`;
  const ofProject = (projectId: number) => [...entries.values()].filter((e) => e.projectId === projectId);
  // подписчики «проекту пора проверить очередь» (автоплей): PATCH проекта и другие места зовут kickProject
  const kickers = new Set<(projectId: number) => void>();
  // линзы — одни на процесс: исполнители ждут линзы своих задач, сироты перезапускаются
  const lenses = createLensRunner({ db, board, bus, engines, jev: deps.jev });
  let lensAc = new AbortController();
  // возобновление после перезапуска: возвраты PR (после каждого опроса PR) и брошенные линзы
  const { resumePrReturns, resumeLenses } = createResume({
    db, engines, entries, key, ofProject, spawn, mergeQueue, lenses, lensSignal: () => lensAc.signal,
  });
  const prLoop = createPrLoop({
    db,
    process: (pid, id, signal) => mergeQueue.mergeOne(pid, id, true, signal),
    afterTick: resumePrReturns,
    onError: (error) => { console.error("Ошибка опроса PR:", error); },
    ...(deps.prPollMs ? { intervalMs: deps.prPollMs } : {}),
  });
  if (Object.keys(engines).length > 0) prLoop.start();

  // конфликт при слиянии разрешает короткий запуск агента — часть слияния, вне числа исполнителей;
  // останавливается вместе с линзами (stopEverything)
  if (Object.keys(engines).length > 0) {
    mergeQueue.setResolver(createConflictResolver({ db, board, bus, engines, signal: () => lensAc.signal }));
  }

  // при старте сервиса — после текущего шага: база и маршруты уже готовы; сбой (база закрыта) пул не роняет
  setImmediate(() => {
    try {
      resumeLenses();
    } catch {
      /* перезапуск линз повторит цикл исполнителя */
    }
  });

  // последняя известная задача исполнителя — из события состояния
  bus.on((ev) => {
    if (ev.type !== "runner.state") return;
    const e = entries.get(key(ev.project_id, ev.name));
    if (e) e.taskId = ev.task_id;
  });

  // пауза владельца (сайт, MCP, Telegram) прерывает исполнителя на этой задаче; паузы агента и сервиса ставит
  // сам исполнитель — их не трогаем. Событие приходит после COMMIT паузы: задача уже в hold, release её не вернёт.
  bus.on((ev) => {
    if (ev.type !== "task.event" || ev.event.kind !== "hold_owner") return;
    void abortTask(ev.project_id, ev.task_id);
  });

  function onTask(projectId: number, taskId: string): Entry[] {
    return ofProject(projectId).filter((e) => e.alive && e.taskId === taskId);
  }

  /** Прервать живых исполнителей на задаче и дождаться их выхода; вернуть их имена. */
  async function abortTask(projectId: number, taskId: string): Promise<string[]> {
    const targets = onTask(projectId, taskId);
    for (const e of targets) {
      // уже прерван (повторная пауза до выхода) — ждём его, но строку журнала не дублируем
      if (e.ac.signal.aborted) continue;
      e.ac.abort();
      e.lines.push(`[${nowMinute()}] ${ownerHoldNote(e.name)} (${taskId})`);
      try {
        board.note(projectId, taskId, "sheber", ownerHoldNote(e.name));
      } catch {
        /* журнал — справка: прерывание важнее строки */
      }
    }
    await Promise.all(targets.map((e) => e.finished));
    return targets.map((e) => e.name);
  }

  /** Имя живого исполнителя на задаче; нет — null. */
  function busyOn(projectId: number, taskId: string): string | null {
    return busyPeer(ofProject(projectId).map((e) => ({ name: e.name, alive: e.alive, task: e.taskId })), taskId);
  }

  const machine = deps.machine;
  // последний отказ в допуске: причина видна в GET /api/runners, пока её не сменит следующая попытка
  let refused: { reason: string; at: number } | undefined;

  /**
   * Допуск нового исполнителя по памяти и процессору (runner/capacity.ts). Нельзя — причина (и она же
   * запоминается для GET /api/runners); можно — null, прежняя причина снимается. Без показаний машины
   * (deps.machine) допуск не проверяется.
   */
  function admitCounts(): { pendingAgents: number; waitingFullChecks: number } {
    // оценка с запасом: каждый живой не простаивающий исполнитель считается ждущим агента (простаивающий ничего не грузит)
    const busy = [...entries.values()].filter((e) => e.alive && !e.idle).length;
    return { pendingAgents: busy, waitingFullChecks: waitingFullChecks() };
  }

  function admit(): string | null {
    if (!machine) return null;
    const why = admitNow(db, machine, admitCounts());
    refused = why ? { reason: why, at: Date.now() } : undefined;
    return why;
  }

  /** Вход допуска сейчас — без записи причины отказа (для показа); без показаний машины — undefined. */
  function admitState(): AdmitInput | undefined {
    return machine ? admitInput(db, machine, admitCounts()) : undefined;
  }

  // «установлен» для автоплея — тем же engineInstalled с пробой, что у исполнителя; ответ живёт PROBE_TTL_MS
  const probes = new Map<string, { ok: boolean; at: number }>();
  const probing = new Map<string, Promise<boolean>>();

  /** Проба движка (одна на движок одновременно); ответ запоминается для installed. */
  function probeEngine(engine: string): Promise<boolean> {
    const cur = probing.get(engine);
    if (cur) return cur;
    const p = engineInstalled(engines, engine, new Map()).then((ok) => {
      probes.set(engine, { ok, at: Date.now() });
      probing.delete(engine);
      return ok;
    });
    probing.set(engine, p);
    return p;
  }

  /** Установлен ли движок по последней пробе; устарела — проба в фоне; не пробовали — undefined. */
  function installed(engine: string): boolean | undefined {
    const known = probes.get(engine);
    if (!known || Date.now() - known.at > PROBE_TTL_MS) void probeEngine(engine);
    return known?.ok;
  }

  function waiting(): string | undefined {
    if (refused && Date.now() - refused.at > WAITING_TTL_MS) refused = undefined;
    return refused?.reason ?? [...entries.values()].find((e) => e.alive && e.waiting !== undefined)?.waiting;
  }

  function freeName(projectId: number, prefix: string, taken: Set<string>): string {
    for (let i = 1; ; i++) {
      const name = `${prefix}-${i}`;
      if (taken.has(name)) continue;
      const e = entries.get(key(projectId, name));
      if (e?.alive) continue;
      return name;
    }
  }

  function reap(projectId: number, minutes = 60): string[] {
    const cutoff = nowMinute(new Date(Date.now() - minutes * 60_000));
    return board.reap(projectId, (agent, task) => {
      const e = entries.get(key(projectId, agent));
      const review = task.status === "review";
      if (e) return e.alive ? null : `процесс ${agent} остановился`;
      if (task.updated > cutoff) return null;
      return review ? `нет активности на проверке больше ${minutes} мин` : `нет активности больше ${minutes} мин`;
    });
  }

  // общая часть start, startAgent и startOnly: запись, лог, цикл исполнителя, обработка конца
  function spawn(s: Spawn): Entry {
    const { projectId, name, area, agent } = s;
    const ac = new AbortController();
    const entry: Entry = {
      projectId,
      name,
      taskId: null,
      since: nowSecond(),
      alive: true,
      idle: false,
      ac,
      finished: Promise.resolve(),
      lines: [],
      ...(agent ? { agentId: agent.id, role: agent.role } : {}),
    };
    entries.set(key(projectId, name), entry);
    // компьютер не засыпает, пока жив хотя бы один исполнитель
    const releaseAwake = awake.hold();
    const log = (line: string) => {
      entry.lines.push(`[${nowMinute()}] ${line}`);
      if (entry.lines.length > LOG_LIMIT) entry.lines.splice(0, entry.lines.length - LOG_LIMIT);
    };
    let lastWait = "";
    // строка об окончании в runner_exits; сбой записи пул не роняет
    const recordExit = (reason: string, kind?: "error") => {
      try {
        insertRunnerExit(db, {
          project_id: projectId,
          name,
          agent_id: agent?.id ?? null,
          time: nowSecond(),
          reason,
          ...(kind ? { kind } : {}),
        });
      } catch (err) {
        log(`${name}: не записал окончание в runner_exits: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    entry.finished = runWorker({
      db,
      board,
      bus,
      projectId,
      name,
      ...(area ? { area } : {}),
      engine: s.engine,
      engines,
      review: s.review,
      budget: s.budget,
      runStart: s.runStart,
      pollMs,
      signal: ac.signal,
      ...(memoryPause ? { memoryPause: runnerPause(memoryPause, { projectId, name, since: entry.since }, entry) } : {}),
      peers: () => ofProject(projectId).map((e) => ({ name: e.name, alive: e.alive, idle: e.idle, task: e.taskId })),
      setIdle: (v) => {
        entry.idle = v;
      },
      setWaiting: (why) => {
        // в лог — только смена причины: исполнитель просыпается на каждое освобождение сессии
        if (why && why !== lastWait) log(`${name}: ${why}`);
        if (why) entry.waiting = lastWait = why;
        else delete entry.waiting;
      },
      ...(s.autoMerge || getProject(db, projectId)?.merge_mode === "pr"
        ? {
            onDone: async (id: string) => {
              const r = await mergeQueue.mergeOne(projectId, id, true);
              log(`слияние ${id}: ${r.result} — ${r.message.split("\n")[0]}`);
            },
          }
        : {}),
      log,
      ...(deps.logsDir ? { logsDir: deps.logsDir } : {}),
      ...(deps.filesDir ? { filesDir: deps.filesDir } : {}),
      ...(agent ? { agent } : {}),
      ...(s.only ? { only: s.only } : {}),
      ...(deps.clock ? { clock: deps.clock } : {}),
      lenses,
      ...(machine ? { overload: () => machineOverload(db, machine)?.what ?? null } : {}),
      jev: deps.jev,
    }).then(
      (r) => {
        states.clear(projectId, name);
        entry.alive = false;
        entry.idle = false;
        entry.taskId = null;
        entry.reason = r.reason;
        releaseAwake();
        recordExit(r.reason);
      },
      (e) => {
        const reason = e instanceof Error ? e.message : String(e);
        log(`${name}: ошибка: ${reason}`);
        states.clear(projectId, name);
        entry.alive = false;
        entry.idle = false;
        entry.taskId = null;
        entry.reason = reason;
        releaseAwake();
        recordExit(reason, "error");
      },
    );
    return entry;
  }

  // запуск исполнителей: обычные, созданный агент, исполнитель дня/роя
  const { start, startAgent, startOnly } = createStarters({ db, engines, entries, key, ofProject, spawn, admit, reap, freeName });

  function toRunner(e: Entry): Runner {
    const r: Runner = {
      project_id: e.projectId,
      name: e.name,
      task_id: e.taskId,
      alive: e.alive,
      idle: e.idle,
      since: e.since,
    };
    // живой исполнитель, ждущий свободную сессию движка, — причина ожидания (причины выхода у живого нет)
    const reason = e.reason ?? (e.alive ? e.waiting : undefined);
    if (reason !== undefined) r.reason = reason;
    Object.assign(r, pauseFields(e));
    if (e.agentId !== undefined) r.agent_id = e.agentId;
    if (e.role !== undefined) r.role = e.role;
    // снимок хука — только у живого исполнителя
    const snap = e.alive ? states.get(e.projectId, e.name) : undefined;
    if (snap) r.agent_state = snap;
    return r;
  }

  function list(projectId: number): Runner[] {
    return ofProject(projectId).map(toRunner);
  }

  /** Все живые по всем проектам: по проекту, затем по времени запуска. */
  function listAll(): Runner[] {
    return [...entries.values()]
      .filter((e) => e.alive)
      .sort((a, b) => a.projectId - b.projectId || (a.since < b.since ? -1 : a.since > b.since ? 1 : 0))
      .map(toRunner);
  }

  // остановить всех живых; вернуть, кого остановили
  async function stopLive(): Promise<Entry[]> {
    const all = [...entries.values()].filter((e) => e.alive);
    for (const e of all) e.ac.abort();
    // фоновые линзы тоже останавливаются: флаг остаётся, при следующем старте их перезапустят
    lensAc.abort();
    lensAc = new AbortController();
    await Promise.all(all.map((e) => e.finished));
    for (const pid of new Set(all.map((e) => e.projectId))) reap(pid, 60);
    return all;
  }

  async function stop(projectId: number, name?: string): Promise<string[]> {
    const targets = ofProject(projectId).filter((e) => e.alive && (name === undefined || e.name === name));
    for (const e of targets) e.ac.abort();
    await Promise.all(targets.map((e) => e.finished));
    reap(projectId, 60);
    return targets.map((e) => e.name);
  }

  return {
    /** Подписка на «проверь очередь проекта»; возвращает отписку. */
    onKick(fn: (projectId: number) => void): () => void {
      kickers.add(fn);
      return () => kickers.delete(fn);
    },
    /** Попросить автоплей проверить очередь проекта (например, после включения auto_start). */
    kickProject(projectId: number): void {
      for (const fn of kickers) fn(projectId);
    },
    start,
    startAgent,
    startOnly,
    /** Допуск нового исполнителя по памяти и процессору: причина отказа или null. */
    admit,
    /** Показания допуска (память, процессор, запас) без записи причины отказа; без показаний машины — undefined. */
    admitState,
    /** Имена подключённых движков. */
    engineNames: (): string[] => Object.keys(engines),
    installed,
    probeEngine,
    /** Причина последнего отказа в допуске (не старше двух минут), иначе — первого живого, ждущего движок; нет — undefined. */
    waiting,
    /** Перезапустить линзы задач с флагом lenses_pending, которые сейчас никто не ведёт; возвращает их ID. */
    resumeLenses,
    list,
    log(projectId: number, name: string): string[] {
      return [...(entries.get(key(projectId, name))?.lines ?? [])];
    },
    stop,
    reap,
    listAll,
    /** Прервать живых исполнителей на задаче (пауза владельца) и дождаться выхода; их имена. */
    abortTask,
    /** Живой исполнитель на задаче или null. */
    busyOn,
    /** Ждать (до timeoutMs, по умолчанию 30 с), пока с задачи уйдёт живой исполнитель; null — ушёл, иначе его имя. */
    waitTaskFree(projectId: number, taskId: string, timeoutMs = deps.taskFreeWaitMs ?? TASK_FREE_WAIT_MS): Promise<string | null> {
      return waitFree(() => busyOn(projectId, taskId), timeoutMs);
    },
    async stopEverything(): Promise<{ project_id: number; name: string }[]> {
      const all = await stopLive();
      return all.map((e) => ({ project_id: e.projectId, name: e.name }));
    },
    async stopAll(): Promise<void> {
      await prLoop.stop();
      await stopLive();
      memoryPause?.stop();
    },
  };
}

export type Pool = ReturnType<typeof createPool>;
