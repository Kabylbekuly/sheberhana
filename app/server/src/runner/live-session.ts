import type { DatabaseSync } from "node:sqlite";
import type { EngineEvent, LiveMode, LiveSession as LiveView, LiveStateKind } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { registerLive } from "../core/live-registry.ts";
import type { LiveHandle } from "../core/live-registry.ts";
import { nowSecond } from "../core/time.ts";
import { getTask } from "../db/tasks.ts";
import type { EngineAdapter, EngineJob, LiveInput } from "../engines/types.ts";

// Живая сессия агента у задачи (окно «Терминал»). Процесс агента не умирает на вопросе владельцу: после хода с
// `sheber ask`/`hold` сессия ждёт ответа (не дольше live_wait_min) и отдаёт его в тот же процесс — в stdin claude
// (`--input-format stream-json`) — или, у движков без живого ввода (codex, qwen), продолжает ту же сессию по её id
// сразу в этом запуске, без нового захвата задачи и холодного старта. Ожидание не считается ни тишиной, ни временем
// запуска (run-watchdog.ts `wait`), событий движка в нём нет — детектору зацикливания ловить нечего.
// По истечении ожидания — как раньше: задача на паузе, ответ потом продолжит сессию по id (db/runs.ts resumeAfterAnswer).

/** Минута ожидания в мс; тесты подменяют. */
export const liveSessionEnv = { minuteMs: 60_000 };

type Usage = Extract<EngineEvent, { type: "usage" }>;
type End = Extract<EngineEvent, { type: "end" }>;

export interface LiveSessionDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  projectId: number;
  taskId: string;
  /** Имя исполнителя: за ним задача возвращается в work при ответе. */
  agent: string;
  engine: string;
  runId: number;
  mode: LiveMode;
  /** Сколько ждать владельца, мин; 0 — не ждать (вопрос сразу ставит паузу, как раньше). */
  waitMin: number;
  /** Сторож запуска: ожидание владельца — не тишина и не время запуска. */
  watch?: { wait(): void; unwait(): void };
  /** Строка в лог запуска и ленту окна «Терминал»: owner — сообщение владельца, live — служебная. */
  feed(type: "owner" | "live", text: string): void;
  log(msg: string): void;
}

/** Текст сообщения агенту, которым приходит ответ на его вопрос. */
export function answerPrompt(taskId: string, reply: string): string {
  return reply.trim() === ""
    ? `Владелец снял паузу по задаче ${taskId} без ответа: реши сам, как лучше, и продолжай с того места, где остановился. ` +
        "Те же правила доски; закончив — git commit и sheber done."
    : `Владелец ответил на твой вопрос по задаче ${taskId}: «${reply}». Задача снова в работе — продолжай с того места, ` +
        "где остановился: тот же worktree, те же правила доски; закончив — отметь критерии, заполни «Итог», git commit и sheber done.";
}

/** Сообщение владельца посреди работы. */
export function ownerPrompt(text: string): string {
  return `Сообщение владельца (из окна «Терминал»): ${text.trim()}\nУчти его и продолжай; если он просит остановиться или сделать иначе — делай, как он сказал.`;
}

export const STOP_PROMPT =
  "Владелец нажал «Остановить»: прерви текущее действие, ничего нового не начинай, одной-двумя фразами напиши, где " +
  "остановился, и жди его сообщения.";
export const CONTINUE_PROMPT = "Владелец нажал «Продолжить»: продолжай работу с того места, где остановился.";

export class LiveSession implements LiveHandle {
  readonly agent: string;
  private readonly d: LiveSessionDeps;
  /** Сообщения, которые ждут конца хода (режим resume или процесс между ходами). */
  private queue: string[] = [];
  private writer: ((text: string, opts?: { now?: boolean }) => void) | null = null;
  private pending: { promise: Promise<string | null>; resolve: (v: string | null) => void; timer: NodeJS.Timeout } | null = null;
  private state: LiveStateKind = "running";
  private waitUntil: string | undefined;
  /** Владелец нажал «Остановить» и ещё не продолжил. */
  private stopped = false;
  /** Агент этого запуска сам поставил задачу на паузу (sheber hold / ask). */
  private held = false;
  /** Ожидание истекло: дальше сессия не ждёт, запуск кончается как раньше. */
  private expired = false;
  private closed = false;
  /** Идёт ход движка или ожидание; false — запуск принял решение закончиться (liveRun), сообщений сессия не берёт. */
  private active = true;
  private readonly unregister: () => void;
  /** Режим resume: прервать текущий ход («Остановить»); сессия потом продолжит его по id. */
  turnAbort: AbortController | null = null;

  /** Живой ввод для движка (`EngineJob.live`). */
  readonly input: LiveInput = {
    attach: (write) => {
      this.writer = write;
      // сообщения, пришедшие до готовности процесса, — сразу в его ввод
      if (this.queue.length > 0 && !(this.held && this.taskOnHold())) {
        const queued = this.queue;
        this.queue = [];
        for (const text of queued) write(text);
        this.changed();
      }
      return () => {
        if (this.writer === write) this.writer = null;
      };
    },
    idle: () => this.idle(),
  };

  constructor(deps: LiveSessionDeps) {
    this.d = deps;
    this.agent = deps.agent;
    this.unregister = registerLive(deps.db, deps.projectId, deps.taskId, this);
    this.changed();
  }

  /** Агент поставил задачу на паузу (обёртка session.hold): следующий простой — ожидание ответа. */
  markHeld(): void {
    this.held = true;
  }

  private taskOnHold(): boolean {
    return getTask(this.d.db, this.d.projectId, this.d.taskId)?.status === "hold";
  }

  view(): LiveView {
    if (this.closed || !this.active) return { live: false };
    const v: LiveView = { live: true, run_id: this.d.runId, engine: this.d.engine, mode: this.d.mode, state: this.state };
    if (this.waitUntil !== undefined) v.wait_until = this.waitUntil;
    if (this.queue.length > 0) v.queued = this.queue.length;
    return v;
  }

  private changed(): void {
    this.d.bus.emit({ type: "live.state", project_id: this.d.projectId, task_id: this.d.taskId, session: this.view() });
  }

  waitingAnswer(): boolean {
    return !this.closed && this.active && !this.expired && this.held && this.taskOnHold();
  }

  /** Отдать текст агенту: в идущее ожидание, иначе сразу в stdin, иначе — в очередь до конца хода. */
  private deliver(text: string): "live" | "queued" {
    if (this.pending) {
      this.settle(text);
      return "live";
    }
    if (this.writer) {
      this.writer(text);
      return "live";
    }
    this.queue.push(text);
    this.changed();
    return "queued";
  }

  deliverAnswer(reply: string): void {
    this.held = false;
    this.d.feed("live", reply.trim() === "" ? "пауза снята без ответа — сессия продолжает работу" : `ответ владельца передан в сессию: ${reply}`);
    this.deliver(answerPrompt(this.d.taskId, reply));
  }

  send(text: string): "live" | "queued" {
    this.d.feed("owner", text);
    if (this.stopped) this.stopped = false;
    return this.deliver(ownerPrompt(text));
  }

  stop(): void {
    if (this.closed || this.stopped) return;
    this.stopped = true;
    this.d.feed("live", "владелец нажал «Остановить»");
    if (this.pending) {
      // уже ждём (ответа на вопрос): ждём дальше, но как остановленная
      this.state = "paused";
      this.changed();
      return;
    }
    if (this.writer) this.writer(STOP_PROMPT, { now: true });
    else this.turnAbort?.abort();
    this.changed();
  }

  cont(): boolean {
    if (this.closed || !this.stopped) return false;
    this.stopped = false;
    this.d.feed("live", "владелец нажал «Продолжить»");
    if (this.pending) {
      // остановка поверх вопроса: «Продолжить» не отвечает на вопрос — ждём дальше
      if (this.held && this.taskOnHold()) {
        this.state = "waiting";
        this.changed();
      } else this.settle(CONTINUE_PROMPT);
    } else this.queue.push(CONTINUE_PROMPT);
    return true;
  }

  /**
   * Ход кончился: следующее сообщение агенту или null — завершиться. Ждёт, если агент спросил и задача на паузе или
   * владелец остановил агента; иначе сразу отдаёт очередь или null.
   */
  idle(): Promise<string | null> {
    if (this.pending) return this.pending.promise;
    if (this.closed) return Promise.resolve(null);
    if (this.queue.length > 0 && !(this.held && this.taskOnHold())) {
      const text = this.queue.join("\n\n");
      this.queue = [];
      this.changed();
      return Promise.resolve(text);
    }
    if (this.expired) return Promise.resolve(null);
    const asking = this.held && this.taskOnHold();
    if (!asking && !this.stopped) return Promise.resolve(null);
    const ms = Math.max(0, this.d.waitMin) * liveSessionEnv.minuteMs;
    if (ms === 0) {
      // «0 — не ждать»: на вопрос — как раньше, пауза без живого ожидания; остановку — на паузу (expire)
      if (asking) this.expired = true;
      else this.expire(false);
      return Promise.resolve(null);
    }
    let resolve!: (v: string | null) => void;
    const promise = new Promise<string | null>((r) => (resolve = r));
    const timer = setTimeout(() => this.expire(this.held && this.taskOnHold()), ms);
    timer.unref?.();
    this.pending = { promise, resolve, timer };
    this.state = this.stopped ? "paused" : "waiting";
    this.waitUntil = nowSecond(new Date(Date.now() + ms));
    this.d.watch?.wait();
    this.d.feed("live", this.stopped ? `остановлен владельцем — ждёт «Продолжить» или сообщения (до ${this.waitUntil.slice(11, 16)})` : `ждёт ответа владельца до ${this.waitUntil.slice(11, 16)} — процесс жив`);
    this.changed();
    return promise;
  }

  private settle(v: string | null): void {
    const p = this.pending;
    if (!p) return;
    clearTimeout(p.timer);
    this.pending = null;
    this.state = "running";
    this.waitUntil = undefined;
    this.d.watch?.unwait();
    this.changed();
    p.resolve(v);
  }

  /** Ожидание истекло: как раньше — задача на паузе; ответ потом продолжит ту же сессию по id. */
  private expire(asking: boolean): void {
    this.expired = true;
    const min = this.d.waitMin;
    const { board, projectId: pid, taskId: id } = this.d;
    try {
      if (asking) {
        board.note(pid, id, "sheber", `живая сессия ждала ответа ${min} мин и закрыта: ответ продолжит ту же сессию по её id`);
      } else if (this.stopped && getTask(this.d.db, pid, id)?.status === "work") {
        // пауза от имени агента (kind hold): ответ владельца продолжит ту же сессию (resumeAfterAnswer)
        board.hold(pid, id, `владелец остановил агента в окне «Терминал»; продолжения не было ${min} мин — ответьте, чтобы агент продолжил ту же сессию`, "agent");
      }
    } catch (e) {
      this.d.log(`${id}: живая сессия: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.d.feed("live", `ожидание владельца истекло (${min} мин) — сессия закрывается`);
    this.settle(null);
  }

  /** Начало запуска движка (liveRun): сессия снова принимает сообщения. */
  begin(): void {
    if (this.closed || this.active) return;
    this.active = true;
    this.changed();
  }

  /** Запуск решил закончиться (liveRun): до следующего begin сообщений не берёт. */
  finish(): void {
    if (!this.active) return;
    this.settle(null);
    this.active = false;
    this.changed();
  }

  /** Запуск кончился: сессия снята с реестра. */
  close(): void {
    if (this.closed) return;
    this.settle(null);
    this.closed = true;
    this.writer = null;
    this.unregister();
    this.changed();
  }
}

/** Живая сессия для запуска: только исполнитель на движке с живым вводом или продолжением сессии. */
export function liveModeOf(adapter: EngineAdapter, job: EngineJob): LiveMode | null {
  if (job.role !== "worker" || job.readOnly || job.textOnly || job.taskId === null) return null;
  if (adapter.liveInput) return "stdin";
  return adapter.resume ? "resume" : null;
}

/** Обёртка session.hold: пауза агентом этого запуска — повод ждать ответа, а не завершаться. */
export function watchHolds(job: EngineJob, live: LiveSession): void {
  const base = job.session;
  job.session = {
    ...base,
    hold: async (reason) => {
      const r = await base.hold(reason);
      if (r.ok) live.markHeld();
      return r;
    },
  };
}

/** Сумма расхода нескольких процессов одной сессии (продолжения по id): токены, ходы и цена складываются. */
export function mergeUsage(list: readonly Usage[]): Usage | null {
  if (list.length === 0) return null;
  const last = list[list.length - 1]!;
  const sum: Usage = { ...last, turns: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0 };
  const models = new Set<string>();
  for (const u of list) {
    sum.turns += u.turns;
    sum.input += u.input;
    sum.output += u.output;
    sum.cache_read += u.cache_read;
    sum.cache_write += u.cache_write;
    sum.cost_usd += u.cost_usd;
    for (const m of u.model.split(",")) if (m !== "") models.add(m);
  }
  sum.model = [...models].join(",");
  return sum;
}

/**
 * Запуск движка с живой сессией. Движок с живым вводом получает `job.live` и сам ждёт ответа в процессе. После конца
 * процесса (любого движка с продолжением) сессия решает, что дальше: ждать ответа или «Продолжить», отдать очередь
 * сообщений — тогда та же сессия продолжается по id (`resumeSessionId`), — или закончить запуск. Наружу — как один
 * процесс: события по порядку, один `usage` (сумма) и один `end`.
 */
export async function* liveRun(adapter: EngineAdapter, job: EngineJob, live: LiveSession | null): AsyncGenerator<EngineEvent> {
  if (!live) {
    yield* adapter.run(job);
    return;
  }
  const base = job.signal;
  const onSession = job.onSession;
  let sid = job.resumeSessionId ?? "";
  job.onSession = (id) => {
    sid = id;
    onSession?.(id);
  };
  if (adapter.liveInput) job.live = live.input;
  live.begin();
  const usages: Usage[] = [];
  try {
    for (;;) {
      const turn = new AbortController();
      live.turnAbort = adapter.liveInput ? null : turn;
      job.signal = AbortSignal.any([base, turn.signal]);
      let end: End | null = null;
      let worked = false;
      for await (const ev of adapter.run(job)) {
        if (ev.type === "usage") {
          usages.push(ev);
          worked = true;
          continue;
        }
        if (ev.type === "end") {
          end = ev;
          break;
        }
        if (ev.type === "text" || ev.type === "step") worked = true;
        yield ev;
      }
      live.turnAbort = null;
      const ownerStop = turn.signal.aborted && !base.aborted;
      // продолжать можно, если процесс поработал (или его прервал владелец) и id сессии известен
      const next = adapter.resume === true && sid !== "" && !base.aborted && (worked || ownerStop) ? await live.idle() : null;
      if (next === null || base.aborted) {
        // решение принято: до конца запуска сессия сообщений не берёт
        live.finish();
        const usage = mergeUsage(usages);
        if (usage) yield usage;
        if (end && ownerStop) end = { type: "end", exit_code: null, error: "остановлен владельцем" };
        yield end ?? { type: "end", exit_code: 1, error: "поток событий кончился без end" };
        return;
      }
      job.resumeSessionId = sid;
      job.resumePrompt = next;
      delete job.live;
      if (adapter.liveInput) job.live = live.input;
    }
  } finally {
    live.finish();
    job.signal = base;
    job.onSession = onSession;
  }
}

/** Создать сессию запуска (или null — движок без живого ввода и продолжения) и подключить её к заданию. */
export function openLive(adapter: EngineAdapter, job: EngineJob, deps: Omit<LiveSessionDeps, "mode">): LiveSession | null {
  const mode = liveModeOf(adapter, job);
  if (!mode) return null;
  const live = new LiveSession({ ...deps, mode });
  watchHolds(job, live);
  return live;
}
