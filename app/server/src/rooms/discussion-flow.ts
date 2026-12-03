import type { ServerEvent } from "@sheberhana/shared";
import { discussionStep } from "./discussion.ts";
import type { DiscussionDeps, DiscussionStepOutcome } from "./discussion.ts";

// Ход обсуждений во времени: шаги discussionStep подряд, между раундами — перерыв ROUND_BREAK_MS,
// который продлевается, пока люди пишут в тему (каждое их сообщение — снова ROUND_BREAK_MS).
// Запуск — по событию room.topic (новое обсуждение, «Доработать») и resumeAll при старте сервиса.

/** Перерыв между раундами. */
export const ROUND_BREAK_MS = 2 * 60_000;

/** Статусы, в которых обсуждение ведёт движок. */
const ACTIVE = new Set(["open", "ideas", "converge"]);

export interface DiscussionFlowDeps extends DiscussionDeps {
  breakMs?: number | undefined;
  /** Шаг (подмена в тестах); по умолчанию discussionStep. */
  step?: ((deps: DiscussionDeps, topicId: number) => Promise<DiscussionStepOutcome>) | undefined;
}

export interface DiscussionFlow {
  /** Вести обсуждение topicId, если оно ещё не ведётся. */
  kick(topicId: number): void;
  /** Все активные обсуждения из базы (старт сервиса). */
  resumeAll(): void;
  /** Ведётся ли обсуждение сейчас (шаг или перерыв). */
  active(topicId: number): boolean;
  /** Обещание: ни одно обсуждение не ведётся. */
  idle(): Promise<void>;
  stop(): void;
}

export function startDiscussionFlow(deps: DiscussionFlowDeps): DiscussionFlow {
  const { db, bus } = deps;
  const breakMs = deps.breakMs ?? ROUND_BREAK_MS;
  const step = deps.step ?? discussionStep;
  const running = new Set<number>();
  /** Перерывы: тема → продлить. */
  const breaks = new Map<number, { extend(): void; end(): void }>();
  let stopped = false;
  let waiters: (() => void)[] = [];

  const settle = () => {
    if (running.size > 0) return;
    const w = waiters;
    waiters = [];
    for (const fn of w) fn();
  };

  function pause(topicId: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const end = () => {
        clearTimeout(timer);
        breaks.delete(topicId);
        resolve();
      };
      const extend = () => {
        clearTimeout(timer);
        timer = setTimeout(end, breakMs);
      };
      breaks.set(topicId, { extend, end });
      extend();
    });
  }

  async function lead(topicId: number): Promise<void> {
    try {
      while (!stopped) {
        const out = await step(deps, topicId);
        if (stopped) break;
        if (out.result === "round") await pause(topicId);
        else if (out.result !== "opened" && out.result !== "converge" && out.result !== "converging") break;
      }
    } catch {
      /* сбой шага не должен ронять сервис: тема ждёт следующего события */
    } finally {
      running.delete(topicId);
      settle();
    }
  }

  function kick(topicId: number): void {
    if (stopped || running.has(topicId)) return;
    running.add(topicId);
    void lead(topicId);
  }

  const isHuman = (author: string) => author !== "system" && !author.startsWith("agent:");

  const off = bus.on((e: ServerEvent) => {
    try {
      if (e.type === "room.topic") {
        if (e.topic.kind === "discussion" && ACTIVE.has(e.topic.status)) kick(e.topic.id);
      } else if (e.type === "room.message") {
        const id = e.message.topic_id;
        if (id !== null && isHuman(e.message.author)) breaks.get(id)?.extend();
      }
    } catch {
      /* слушатель не должен ронять шину */
    }
  });

  return {
    kick,
    resumeAll() {
      const rows = db.prepare("SELECT id FROM topics WHERE kind = 'discussion' AND status IN ('open', 'ideas', 'converge') ORDER BY id").all() as { id: number }[];
      for (const r of rows) kick(Number(r.id));
    },
    active: (topicId) => running.has(topicId),
    idle: () =>
      new Promise<void>((resolve) => {
        waiters.push(resolve);
        settle();
      }),
    stop() {
      stopped = true;
      off();
      for (const b of [...breaks.values()]) b.end();
    },
  };
}
