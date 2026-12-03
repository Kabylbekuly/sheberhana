import { Link } from "react-router";
import type { TaskWaiting, WaitKind } from "@sheberhana/shared";

/** Ключ причины ожидания: `проект/ID`, как у готовых задач — одна карта на доске проекта и на общей. */
export const waitKey = (pid: number, id: string) => `${pid}/${id}`;

/** Карта причин ожидания из ответов `GET /api/projects/:pid/waiting`. */
export function waitMap(pid: number, tasks: TaskWaiting[] | undefined, into = new Map<string, TaskWaiting>()): Map<string, TaskWaiting> {
  for (const w of tasks ?? []) into.set(waitKey(pid, w.task_id), w);
  return into;
}

/** Цвет полоски слева по виду причины: задача ждёт другую — спокойно, машина занята — предупреждение. */
const TONE: Record<WaitKind, string> = {
  dep: "border-muted-foreground/40",
  scope: "border-warning/60",
  no_runner: "border-muted-foreground/40",
  engine: "border-warning/60",
  memory: "border-warning/60",
  cpu: "border-warning/60",
};

/**
 * Почему новая задача не стартует — одной строкой словами сервиса: «ждёт SPR-…», «файлы заняты задачей SPR-…»,
 * «нет свободного исполнителя», «движок claude занят (6 из 6)». Мешающая задача — ссылкой поверх карточки.
 */
export function WaitWhy({ pid, why }: { pid: number; why: TaskWaiting }) {
  const { text, blocker_id: id } = why;
  const at = id ? text.indexOf(id) : -1;
  const link = id ? (
    <Link
      data-part="wait-blocker"
      to={`/p/${pid}/tasks/${encodeURIComponent(id)}`}
      className="relative z-10 font-mono text-foreground! underline-offset-2 hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      {id}
    </Link>
  ) : null;
  return (
    <p data-part="wait-why" data-kind={why.kind} title={text} className={`m-0 break-words border-l-2 pl-2 text-xs text-muted-foreground ${TONE[why.kind]}`}>
      {link && at >= 0 ? (
        <>
          {text.slice(0, at)}
          {link}
          {text.slice(at + id!.length)}
        </>
      ) : (
        <>
          {text}
          {link ? <> · {link}</> : null}
        </>
      )}
    </p>
  );
}
