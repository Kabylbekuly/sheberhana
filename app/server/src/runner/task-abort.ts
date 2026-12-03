import type { Task } from "@sheberhana/shared";

// Задача и живой исполнитель на ней: пауза владельца прерывает запуск, снятие паузы и взятие ждут,
// пока исполнитель уйдёт с задачи. Живость — по пулу, а не по полю owner задачи.

/** Сколько снятие паузы ждёт, пока исполнитель уйдёт с задачи, мс (как остановка исполнителя). */
export const TASK_FREE_WAIT_MS = 30_000;

/** Строка журнала о прерванном запуске после паузы владельца. */
export function ownerHoldNote(runner: string): string {
  return `пауза владельца: запуск ${runner} прерван`;
}

/** Текст отказа снятия паузы, пока исполнитель ещё на задаче. */
export function stillWorking(runner: string): string {
  return `исполнитель ${runner} ещё работает над задачей — подождите или остановите его`;
}

interface PeerLike {
  name: string;
  alive: boolean;
  task?: string | null;
}

/** Имя живого исполнителя (кроме `self`), стоящего на задаче taskId; нет — null. */
export function busyPeer(peers: readonly PeerLike[], taskId: string, self?: string): string | null {
  return peers.find((p) => p.alive && p.name !== self && p.task === taskId)?.name ?? null;
}

/** Фильтр взятия: разрешённые `only` задачи, на которых не стоит другой живой исполнитель. */
export function notBusy(self: string, peers: () => readonly PeerLike[], only: (task: Task) => boolean = () => true): (task: Task) => boolean {
  return (task) => only(task) && busyPeer(peers(), task.id, self) === null;
}

/** Ждать, пока busy() вернёт null, не дольше timeoutMs; вернуть последнее значение (null — освободилась). */
export async function waitFree(busy: () => string | null, timeoutMs: number, stepMs = 50): Promise<string | null> {
  const until = Date.now() + timeoutMs;
  let who = busy();
  while (who !== null && Date.now() < until) {
    await new Promise((r) => setTimeout(r, Math.min(stepMs, Math.max(1, until - Date.now()))));
    who = busy();
  }
  return who;
}
