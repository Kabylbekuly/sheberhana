import type { DatabaseSync } from "node:sqlite";
import type { Notification, NotificationKind, ServerEvent } from "@sheberhana/shared";
import { eventKind } from "../core/event-kind.ts";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { activeLimitHits } from "../db/quota.ts";
import { getTask } from "../db/tasks.ts";

// Уведомления по событиям журнала задачи (task.event): паузы, сбои проверки и слияния,
// лимит движка, готовность к приёмке/проверке и влитие.

const BOUNCE_PREFIX = "СЛИЯНИЕ НЕ ПРОШЛО: ";

export interface EmitForTaskInput {
  kind: NotificationKind;
  project_id: number;
  task_id: string;
  title: string;
  text: string;
}

export interface TaskNotifierDeps {
  db: DatabaseSync;
  now: () => Date;
  taskLabel: (projectId: number, taskId: string) => string;
  emitForTask: (input: EmitForTaskInput) => Notification | null;
  emitLimitHit: (projectId: number, engine: string, untilKey: string, text: string, taskId?: string) => void;
  clearTaskState: (projectId: number, taskId: string) => void;
  clearActiveHold: (projectId: number, taskId: string) => void;
}

export interface TaskNotifier {
  onTaskEvent(ev: Extract<ServerEvent, { type: "task.event" }>): void;
}

export function createTaskNotifier(deps: TaskNotifierDeps): TaskNotifier {
  const { db, now, taskLabel, emitForTask, emitLimitHit, clearTaskState, clearActiveHold } = deps;

  function onTaskEvent(ev: Extract<ServerEvent, { type: "task.event" }>): void {
    const kind = ev.event.kind ?? eventKind(ev.event.text, ev.event.who);
    const text = ev.event.text;

    if (kind === "resume" || kind === "take" || kind === "review_take") {
      clearTaskState(ev.project_id, ev.task_id);
      return;
    }

    switch (kind) {
      case "hold": {
        const reason = text.startsWith("HOLD: ") ? text.slice("HOLD: ".length) : text;
        emitForTask({
          kind: "hold_question",
          project_id: ev.project_id,
          task_id: ev.task_id,
          title: `Вопрос агента: ${taskLabel(ev.project_id, ev.task_id)}`,
          text: reason,
        });
        break;
      }
      case "hold_auto": {
        const reason = text.startsWith("HOLD: ") ? text.slice("HOLD: ".length) : text;
        emitForTask({
          kind: "failed",
          project_id: ev.project_id,
          task_id: ev.task_id,
          title: `Пауза после сбоя: ${taskLabel(ev.project_id, ev.task_id)}`,
          text: reason,
        });
        break;
      }
      case "check_failed": {
        emitForTask({
          kind: "failed",
          project_id: ev.project_id,
          task_id: ev.task_id,
          title: `Проверка не прошла: ${taskLabel(ev.project_id, ev.task_id)}`,
          text,
        });
        break;
      }
      case "bounced": {
        const reason = text.startsWith(BOUNCE_PREFIX) ? text.slice(BOUNCE_PREFIX.length) : text;
        emitForTask({
          kind: "failed",
          project_id: ev.project_id,
          task_id: ev.task_id,
          title: `Слияние не прошло: ${taskLabel(ev.project_id, ev.task_id)}`,
          text: reason,
        });
        break;
      }
      case "release":
      case "review_release": {
        if (text.includes("лимит движка") || text.includes("лимит до")) {
          const hit = activeLimitHits(db, now()).find((h) => h.project_id === ev.project_id && h.task_id === ev.task_id)
            ?? activeLimitHits(db, now())[0];
          const engine = hit?.engine ?? "unknown";
          const until = hit?.until ?? nowSecond(now()).slice(0, 13);
          emitLimitHit(ev.project_id, engine, until, text, ev.task_id);
        }
        break;
      }
      case "done":
      case "approve": {
        const project = getProject(db, ev.project_id);
        if (!project || project.auto_merge) break;
        const task = getTask(db, ev.project_id, ev.task_id);
        if (task?.merged) break;
        emitForTask({
          kind: "ready_to_accept",
          project_id: ev.project_id,
          task_id: ev.task_id,
          title: `Готово к приёмке: ${taskLabel(ev.project_id, ev.task_id)}`,
          text,
        });
        break;
      }
      case "to_review": {
        emitForTask({
          kind: "ready_to_accept",
          project_id: ev.project_id,
          task_id: ev.task_id,
          title: `Ждёт проверки: ${taskLabel(ev.project_id, ev.task_id)}`,
          text,
        });
        break;
      }
      case "merged": {
        clearActiveHold(ev.project_id, ev.task_id);
        emitForTask({
          kind: "merged",
          project_id: ev.project_id,
          task_id: ev.task_id,
          title: `Влито: ${taskLabel(ev.project_id, ev.task_id)}`,
          text,
        });
        break;
      }
      default:
        break;
    }
  }

  return { onTaskEvent };
}
