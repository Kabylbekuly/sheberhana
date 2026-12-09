import type { DatabaseSync } from "node:sqlite";
import type { LiveDelivered, LiveSession } from "@sheberhana/shared";

// Реестр живых сессий агентов (окно «Терминал»): исполнитель регистрирует сессию задачи на время запуска
// (runner/live-session.ts), доска и API находят её по задаче. Ключ — база: у сервиса и тестов свои реестры, как у
// шагов запуска (runner/session.ts).

/** Живая сессия задачи, как её видят доска и API. */
export interface LiveHandle {
  /** Имя исполнителя: при ответе в живую сессию задача возвращается в work за ним же. */
  readonly agent: string;
  /** Состояние для окна «Терминал». */
  view(): LiveSession;
  /** Сессия ждёт ответа на вопрос агента (задача на паузе от агента этого запуска). */
  waitingAnswer(): boolean;
  /** Ответ владельца на вопрос: доска уже вернула задачу в work. */
  deliverAnswer(reply: string): void;
  /** Сообщение владельца посреди работы или после «Остановить». */
  send(text: string): Exclude<LiveDelivered, "answer">;
  /** «Остановить»: прервать текущий ход, сессия ждёт «Продолжить» или сообщения. */
  stop(): void;
  /** «Продолжить» после «Остановить»; false — сессия не остановлена. */
  cont(): boolean;
}

const registries = new WeakMap<DatabaseSync, Map<string, LiveHandle>>();
const key = (projectId: number, taskId: string) => `${projectId}\u0000${taskId}`;

/** Регистрирует сессию задачи; возвращает снятие (снимает только свою — новую сессию той же задачи не трогает). */
export function registerLive(db: DatabaseSync, projectId: number, taskId: string, handle: LiveHandle): () => void {
  let map = registries.get(db);
  if (!map) registries.set(db, (map = new Map()));
  const k = key(projectId, taskId);
  map.set(k, handle);
  return () => {
    if (map.get(k) === handle) map.delete(k);
  };
}

export function getLive(db: DatabaseSync, projectId: number, taskId: string): LiveHandle | undefined {
  return registries.get(db)?.get(key(projectId, taskId));
}

/** Состояние для API: нет сессии — `{ live: false }`. */
export function liveView(db: DatabaseSync, projectId: number, taskId: string): LiveSession {
  return getLive(db, projectId, taskId)?.view() ?? { live: false };
}
