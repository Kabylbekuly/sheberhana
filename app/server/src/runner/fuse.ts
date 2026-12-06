import type { DatabaseSync } from "node:sqlite";
import type { ServerEvent, TaskEventKind } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { eventKind } from "../core/event-kind.ts";
import { nowSecond } from "../core/time.ts";
import { addFuseTask, clearFuse, getFuse, tripFuse } from "../db/fuse.ts";
import type { ProjectFuse } from "../db/fuse.ts";
import { getTask } from "../db/tasks.ts";

// Предохранитель очереди проекта (журнал помех № 11). Раньше одна общая поломка клала на паузу всю очередь:
// исполнитель брал задачу, копия не создавалась, задача вставала на паузу, и он тут же брал следующую — 04.12
// автоплей за минуту перебрал так 16 задач. Теперь две задачи подряд, упавшие на одном и том же техническом сбое
// (подготовка копии, хук before_run, запуск движка, исполнитель вышел или молчал), включают предохранитель:
// исполнители проекта не берут ни работы, ни проверки, автоплей не запускает новых, владельцу — один пункт
// «Ждёт меня». «Продолжить» снимает с паузы задачи, упавшие по этой причине, и запускает очередь снова.

/** Подпись пункта «Ждёт меня» и заметок предохранителя. */
export const FUSE_WHO = "fuse";

/** Технические паузы: сбой подготовки, запуска или окружения, а не итог работы агента над задачей. */
const TECH_RE = [
  /^не удалось создать worktree/,
  /^проверить нельзя/,
  /^хук before_run/,
  /^не удалось прочитать правила/,
  /^движок \S+ не запустился/,
  /завершился, не закрыв задачу/,
  /завершился, не вынеся решения/,
  /^молчал \d+ мин/,
  /^сбой окружения/,
];

/** События, после которых «подряд» обрывается: агент или проверка дошли до итога — очередь работает. */
const PROGRESS = new Set<TaskEventKind>(["hold", "check_failed", "done", "to_review", "approve", "reject", "merged", "bounced"]);

/**
 * Причина технической паузы для сравнения сбоев: без «HOLD: », имени задачи и исполнителя, оценки Jev и чисел.
 * Пауза не техническая (вопрос агента, возвраты проверки, зацикливание, предел повышения модели) — null.
 */
export function fuseCause(text: string, taskId: string): string | null {
  const reason = text.replace(/^HOLD:\s*/, "").trim();
  if (!TECH_RE.some((re) => re.test(reason))) return null;
  return reason
    .split(taskId)
    .join("<задача>")
    .replace(/^(проверяющий )?\S+ (?=завершился)/, "$1<исполнитель> ")
    .replace(/\s*\(оценка Jev[^)]*\)/, "")
    .replace(/\d+/g, "N")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/** Текст пункта «Ждёт меня». */
export function fuseText(f: Pick<ProjectFuse, "reason" | "tasks">): string {
  const which = f.tasks.length > 0 ? ` (${f.tasks.join(", ")})` : "";
  return (
    `предохранитель: задачи подряд упали одинаково${which} — ${f.reason}. ` +
    "Новые задачи проекта не берутся, автоплей стоит. Исправьте причину и нажмите «Продолжить»: эти задачи снимутся с паузы, очередь пойдёт дальше"
  );
}

/** Почему исполнитель проекта ждёт; предохранитель не срабатывал — null. */
export function fuseWaitReason(db: DatabaseSync, projectId: number): string | null {
  const f = getFuse(db, projectId);
  if (!f) return null;
  const why = f.reason.length > 160 ? `${f.reason.slice(0, 159)}…` : f.reason;
  return `предохранитель: задачи подряд упали одинаково (${why}) — новых не беру, жду решения владельца`;
}

/** Выход исполнителя, когда предохранитель стоит, а ждать нечего. */
export const FUSE_IDLE_REASON = "предохранитель стоит, а брать в проекте нечего — выхожу";

/** Ни новых задач, ни ждущих проверки: исполнителю и без предохранителя брать нечего. */
function nothingToTake(db: DatabaseSync, projectId: number): boolean {
  const r = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND status IN ('new', 'review')").get(projectId);
  return Number(r?.n ?? 0) === 0;
}

/**
 * Проверка предохранителя исполнителем между задачами: сработал — ставит причину ожидания (один раз), ждёт круг
 * и отвечает true (ничего не брать); снят — снимает причину и отвечает false. Начатую задачу исполнитель доделывает.
 * Сработал, а брать в проекте нечего (ни new, ни review) — исполнитель выходит (stop), как вышел бы и без
 * предохранителя: иначе он ждал бы вечно, хотя очередь пуста.
 */
export function fuseGate(o: {
  db: DatabaseSync;
  pid: number;
  name: string;
  setWaiting(why: string | null): void;
  log(line: string): void;
  wait(): Promise<void>;
  stop(why: string): never;
}): () => Promise<boolean> {
  let fused = false;
  return async () => {
    const why = fuseWaitReason(o.db, o.pid);
    if (why === null) {
      if (fused) o.setWaiting(null);
      fused = false;
      return false;
    }
    if (nothingToTake(o.db, o.pid)) {
      if (fused) o.setWaiting(null);
      o.stop(FUSE_IDLE_REASON);
    }
    if (!fused) {
      o.setWaiting(why);
      o.log(`${o.name}: ${why}`);
    }
    fused = true;
    await o.wait();
    return true;
  };
}

export interface FuseDeps {
  db: DatabaseSync;
  bus: EventBus;
  board: Pick<Board, "note" | "resume">;
  /** Запустить очередь проекта после снятия (автоплей). */
  kick(projectId: number): void;
}

export function createFuse(deps: FuseDeps) {
  const { db, bus, board } = deps;
  // последняя техническая пауза проекта с начала «подряд»; в памяти: после перезапуска сервиса счёт заново
  const last = new Map<number, { cause: string; task: string }>();

  function onTechHold(pid: number, id: string, text: string): void {
    const cause = fuseCause(text, id);
    if (cause === null) {
      last.delete(pid);
      return;
    }
    const reason = text.replace(/^HOLD:\s*/, "").trim();
    const tripped = getFuse(db, pid);
    if (tripped) {
      // соседний исполнитель упал на том же, пока предохранитель срабатывал: задача — в тот же список
      if (tripped.cause !== cause || tripped.tasks.includes(id)) return;
      addFuseTask(db, pid, id, reason);
      board.note(pid, id, FUSE_WHO, "предохранитель уже стоит по этой причине: задача снимется с паузы вместе с остальными по «Продолжить»");
      return;
    }
    const prev = last.get(pid);
    if (!prev || prev.cause !== cause || prev.task === id) {
      last.set(pid, { cause, task: id });
      return;
    }
    last.delete(pid);
    if (!tripFuse(db, { project_id: pid, cause, reason, tasks: [prev.task, id], tripped: nowSecond() })) return;
    board.note(
      pid,
      id,
      FUSE_WHO,
      `предохранитель: вторая задача подряд упала так же, как ${prev.task}, — новые задачи проекта не берутся, автоплей стоит до решения владельца («Ждёт меня»)`,
    );
  }

  function onEvent(ev: ServerEvent): void {
    if (ev.type !== "task.event") return;
    const kind = ev.event.kind ?? eventKind(ev.event.text, ev.event.who);
    try {
      if (kind === "hold_auto") onTechHold(ev.project_id, ev.task_id, ev.event.text);
      else if (PROGRESS.has(kind)) last.delete(ev.project_id);
    } catch (err) {
      console.error(`предохранитель: событие ${ev.task_id} не разобрано: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * «Продолжить»: снять предохранитель, снять с паузы его задачи, которые всё ещё стоят на той же причине
   * (владелец мог уже снять или поставить на паузу сам), и запустить очередь проекта.
   */
  function reset(projectId: number): { resumed: string[] } {
    const f = clearFuse(db, projectId);
    if (!f) throw new BoardError("conflict", "предохранитель проекта не срабатывал — продолжать нечего");
    last.delete(projectId);
    const resumed: string[] = [];
    for (const id of f.tasks) {
      const t = getTask(db, projectId, id);
      if (t?.status !== "hold" || fuseCause(t.hold_reason ?? "", id) !== f.cause) continue;
      board.resume(projectId, id);
      resumed.push(id);
    }
    deps.kick(projectId);
    return { resumed };
  }

  const unsubscribe = bus.on(onEvent);
  return {
    reset,
    dispose(): void {
      unsubscribe();
    },
  };
}

export type Fuse = ReturnType<typeof createFuse>;
