import type { DatabaseSync } from "node:sqlite";
import type {
  Notification,
  NotificationChannels,
  NotificationKind,
  QuietHours,
  Runner,
  ServerEvent,
} from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { exitKind } from "../core/event-kind.ts";
import { nowSecond } from "../core/time.ts";
import { getNotificationSettings, insertNotification } from "../db/notifications.ts";
import { findBuildByPlan } from "../db/orchestra.ts";
import { getProject } from "../db/projects.ts";
import { activeLimitHits } from "../db/quota.ts";
import { getTask, listTasks } from "../db/tasks.ts";
import { ROLE_FAILED_TEXT, WAIT_OWNER_TEXT } from "../orchestra/rounds.ts";
import { detectEngineLimit } from "../engines/limit.ts";
import { createChannelRegistry, resolveChannels } from "./channels.ts";
import type { ChannelRegistry } from "./channels.ts";
import type { JevClient } from "../routing/jev.ts";
import { roomTopicNotice } from "../rooms/attention-notify.ts";
import { createQuotaNotifier } from "./notifier-quota.ts";
import type { EmitInput } from "./notifier-quota.ts";
import { createTaskNotifier } from "./notifier-task.ts";
import type { EmitForTaskInput } from "./notifier-task.ts";

// Подписчик шины: замечает события, требующие человека, пишет в ленту notifications,
// отдаёт внешним каналам (notify/channels.ts) и публикует событие сокета `notification`.

const TEXT_MAX = 300;

function clip(s: string, max = TEXT_MAX): string {
  const t = s.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function clockMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return h * 60 + m;
}

/** Идут ли сейчас тихие часы (`from <= now < to`; если `from > to`, интервал проходит через полночь). */
export function isQuietHours(quiet: QuietHours | null, now: Date = new Date()): boolean {
  if (!quiet) return false;
  const from = clockMinutes(quiet.from);
  const to = clockMinutes(quiet.to);
  if (from === to) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  return from < to ? cur >= from && cur < to : cur >= from || cur < to;
}

export interface NotifierDeps {
  db: DatabaseSync;
  bus: EventBus;
  /** Подключаемые каналы доставки (Telegram и др.). Нет — создаётся пустой реестр. */
  channels?: ChannelRegistry;
  /** Текущие исполнители проекта (из пула); нет — отслеживаются по событиям runner.state на шине. */
  listRunners?: (projectId: number) => Runner[];
  /** Текущее время (для тестов тихих часов и окон квоты). */
  now?: () => Date;
  /** Jev: в тихие часы пропускает во внешние каналы только то, что не терпит до утра; нет — тихие часы для всех. */
  jev?: JevClient | undefined;
}

/** Виды, которые в тихие часы может пропустить Jev: остальное (влито, готово, запас) всегда ждёт утра. */
const URGENT_CANDIDATES: ReadonlySet<NotificationKind> = new Set(["hold_question", "failed", "orchestra_waiting"]);
/** Уровень шкалы срочности, с которого уведомление будит владельца, и нужная уверенность. */
const URGENT_LEVEL = 2;
const URGENT_MIN_CONFIDENCE = 0.7;
const URGENCY_CRITERIA = [
  "Может подождать до утра: мелочь, справка, ничего не стоит.",
  "Желательно днём: работа по этой задаче стоит, но остальные задачи идут.",
  "Срочно, даже ночью: встала вся работа, теряются деньги или данные, нужен ответ владельца прямо сейчас.",
];

export interface Notifier {
  channels: ChannelRegistry;
  dispose(): void;
}

export function createNotifier(deps: NotifierDeps): Notifier {
  const { db, bus, listRunners } = deps;
  const channels = deps.channels ?? createChannelRegistry();
  const now = deps.now ?? (() => new Date());

  // Антидубль по задачам: последний созданный вид по задаче и активный hold (сбрасывается только на resume/take/merged).
  const lastTaskKind = new Map<string, NotificationKind>();
  const activeHold = new Set<string>();
  // Последняя ошибка end из run.event по run_id (для распознавания отказа движка / лимита на run.finished).
  const runEndErrors = new Map<number, string>();
  // Живые исполнители по проекту, увиденные на шине.
  const liveRunners = new Map<number, Set<string>>();
  // Последнее состояние оркестра/плана, чтобы не слать повторно одинаковый статус.
  const lastOrchestraState = new Map<number, string>();
  const lastPlanState = new Map<number, string>();
  // Причина автопаузы оркестра из системного сообщения раундов (до события orchestra.changed paused).
  const pauseReason = new Map<number, string>();
  // Последний увиденный статус темы чата команды (rooms/attention-notify.ts).
  const lastTopicStatus = new Map<number, string>();

  const taskKey = (projectId: number, taskId: string) => `${projectId}\0${taskId}`;

  function taskLabel(projectId: number, taskId: string): string {
    const task = getTask(db, projectId, taskId);
    return task ? `${task.id}: ${task.title}` : taskId;
  }

  function emit(input: EmitInput): Notification | null {
    const project = getProject(db, input.project_id);
    if (!project) return null;

    const settings = getNotificationSettings(db);
    if (settings.projects.length > 0 && !settings.projects.includes(input.project_id)) return null;

    const rule = settings.rules[input.kind];
    const at = now();
    const quiet = isQuietHours(settings.quiet_hours, at);
    const { channels: effective, names } = resolveChannels(rule, quiet);
    if (names.length === 0) return null;

    const record = insertNotification(db, {
      kind: input.kind,
      project_id: input.project_id,
      ...(input.task_id !== undefined ? { task_id: input.task_id } : {}),
      title: clip(input.title, 160),
      text: clip(input.text),
      url: input.url,
      time: nowSecond(at),
      channels: names,
    });
    if (effective.app || effective.browser) {
      bus.emit({ type: "notification", project_id: record.project_id, notification: record });
    }
    channels.dispatch(record, effective);
    if (quiet && deps.jev && URGENT_CANDIDATES.has(input.kind) && (rule.telegram || rule.browser)) void wakeIfUrgent(input, record, rule);
    return record;
  }

  // Тихие часы: Jev оценивает срочность; срочное уходит во внешние каналы правила (Telegram, браузер), остальное ждёт утра.
  async function wakeIfUrgent(input: EmitInput, record: Notification, rule: NotificationChannels): Promise<void> {
    const answers = await deps.jev!.ask(
      { kind: input.kind, title: input.title, text: input.text, project: getProject(db, input.project_id)?.name ?? "" },
      { urgency: { type: "score", instructions: "Насколько срочно будить владельца этим уведомлением ночью?", criteria: URGENCY_CRITERIA } },
    );
    const a = answers?.urgency;
    if (!a || a.type !== "score" || a.confidence < URGENT_MIN_CONFIDENCE || a.score < URGENT_LEVEL - 0.5) return;
    channels.dispatch(
      { ...record, title: clip(`🔔 Срочно: ${record.title}`, 160) },
      { app: true, browser: rule.browser, telegram: rule.telegram },
    );
  }

  function emitForTask(input: EmitForTaskInput): Notification | null {
    const key = taskKey(input.project_id, input.task_id);
    if (input.kind === "hold_question") {
      if (activeHold.has(key)) return null;
    } else if (lastTaskKind.get(key) === input.kind) {
      return null;
    }
    const created = emit({
      ...input,
      url: `/p/${input.project_id}/tasks/${input.task_id}`,
    });
    if (created) {
      lastTaskKind.set(key, input.kind);
      if (input.kind === "hold_question") activeHold.add(key);
    }
    return created;
  }

  const { emitLimitHit, checkQuota } = createQuotaNotifier({
    db,
    now,
    emit,
    markTaskKind: (projectId, taskId, kind) => {
      lastTaskKind.set(taskKey(projectId, taskId), kind);
    },
  });

  const { onTaskEvent } = createTaskNotifier({
    db,
    now,
    taskLabel,
    emitForTask,
    emitLimitHit,
    clearTaskState: (projectId, taskId) => {
      const key = taskKey(projectId, taskId);
      activeHold.delete(key);
      lastTaskKind.delete(key);
    },
    clearActiveHold: (projectId, taskId) => {
      activeHold.delete(taskKey(projectId, taskId));
    },
  });

  function onRunFinished(ev: Extract<ServerEvent, { type: "run.finished" }>): void {
    const { run } = ev;
    const endError = runEndErrors.get(run.id) ?? "";
    runEndErrors.delete(run.id);

    const limitDetected = endError ? detectEngineLimit(run.engine, endError) : null;
    const activeHit = activeLimitHits(db, now()).find(
      (h) => h.engine === run.engine && (h.run_id === run.id || h.time >= run.started),
    );
    if (limitDetected || activeHit) {
      const untilKey = activeHit?.until ?? (limitDetected?.until ? nowSecond(limitDetected.until) : nowSecond(now()).slice(0, 13));
      const detail = activeHit
        ? `Лимит движка ${run.engine} исчерпан до ${activeHit.until.slice(0, 16)}`
        : `Лимит движка ${run.engine}: ${limitDetected!.text}`;
      emitLimitHit(run.project_id, run.engine, untilKey, detail, run.task_id ?? undefined);
    } else if (run.status === "error" || run.status.startsWith("error")) {
      const taskId = run.task_id ?? undefined;
      if (taskId) {
        emitForTask({
          kind: "failed",
          project_id: run.project_id,
          task_id: taskId,
          title: `Сбой движка ${run.engine}: ${taskLabel(run.project_id, taskId)}`,
          text: endError || `Запуск #${run.id} завершился со статусом ${run.status}`,
        });
      } else {
        emit({
          kind: "failed",
          project_id: run.project_id,
          title: `Сбой движка ${run.engine}`,
          text: endError || `Запуск #${run.id} завершился со статусом ${run.status}`,
          url: `/p/${run.project_id}`,
        });
      }
    }

    checkQuota(run.project_id, run.engine);
  }

  function onRunnerState(ev: Extract<ServerEvent, { type: "runner.state" }>): void {
    let set = liveRunners.get(ev.project_id);
    if (ev.alive) {
      if (!set) {
        set = new Set();
        liveRunners.set(ev.project_id, set);
      }
      set.add(ev.name);
      return;
    }

    set?.delete(ev.name);
    const reason = (ev.reason ?? "").trim();

    if (reason.startsWith("лимит движка:")) {
      const hit = activeLimitHits(db, now())[0];
      const engine = hit?.engine ?? "unknown";
      const until = hit?.until ?? nowSecond(now()).slice(0, 13);
      emitLimitHit(ev.project_id, engine, until, reason);
      return;
    }

    const kind = exitKind(reason);
    if (kind === "error") {
      emit({
        kind: "failed",
        project_id: ev.project_id,
        title: `Ошибка исполнителя ${ev.name}`,
        text: reason,
        url: `/p/${ev.project_id}/agents`,
      });
      return;
    }
    if (kind === "budget") {
      emit({
        kind: "failed",
        project_id: ev.project_id,
        title: `Потолок расхода: ${ev.name}`,
        text: reason,
        url: `/p/${ev.project_id}/agents`,
      });
      return;
    }
    if (kind === "stopped" || reason.includes("проверить некому")) return;

    const othersFromBus = (set?.size ?? 0) > 0;
    const othersFromPool = listRunners ? listRunners(ev.project_id).some((r) => r.alive && r.name !== ev.name) : false;
    if (othersFromBus || othersFromPool) return;

    // «задач больше нет» — как в overview/attention.ts: пауза, проверка и невлитая готовая задача — ещё не конец
    const project = getProject(db, ev.project_id);
    const remaining = listTasks(db, ev.project_id, { status: ["new", "work", "hold", "review", "done"] }).filter(
      (t) => t.status !== "done" || (!t.merged && project?.auto_merge === false),
    );
    if (remaining.length > 0) return;

    emit({
      kind: "runners_idle",
      project_id: ev.project_id,
      title: `Исполнители закончили: ${project?.name ?? `#${ev.project_id}`}`,
      text: reason || "Все исполнители проекта закончили работу, задач больше нет",
      url: `/p/${ev.project_id}`,
    });
  }

  function onOrchestraChanged(ev: Extract<ServerEvent, { type: "orchestra.changed" }>): void {
    const o = ev.orchestra;
    const label = o.kind === "idea" ? "Чат идеи" : "Оркестр";
    const baseUrl = o.kind === "idea" ? `/p/${ev.project_id}/chats/${o.id}` : `/p/${ev.project_id}/orchestras/${o.id}`;

    if (o.status === "paused" || o.status === "summary") {
      if (lastOrchestraState.get(o.id) === o.status) return;
      lastOrchestraState.set(o.id, o.status);
      // пауза владельцем с сайта — не «ждёт решения»; ждёт только пауза раундов (вопрос владельцу, сбой ролей)
      const why = pauseReason.get(o.id);
      pauseReason.delete(o.id);
      if (o.status === "paused" && why === undefined) return;
      const url = o.status === "summary" && o.kind !== "idea" ? `${baseUrl}/summary` : baseUrl;
      emit({
        kind: "orchestra_waiting",
        project_id: ev.project_id,
        title: `${label} №${o.id} ждёт решения`,
        text: o.status === "summary" ? `Итог готов: ${clip(o.goal, 200)}` : `${why}: ${clip(o.goal, 200)}`,
        url,
      });
      return;
    }

    if (o.status === "failed") {
      if (lastOrchestraState.get(o.id) === "failed") return;
      lastOrchestraState.set(o.id, "failed");
      emit({
        kind: "failed",
        project_id: ev.project_id,
        title: `${label} №${o.id}: ошибка`,
        text: clip(o.goal, 200),
        url: baseUrl,
      });
      return;
    }

    lastOrchestraState.set(o.id, o.status);
  }

  function onOrchestraMessage(ev: Extract<ServerEvent, { type: "orchestra.message" }>): void {
    // раунды пишут системное сообщение прямо перед переходом в paused
    if (ev.message.kind === "system") {
      const t = ev.message.text;
      if (t.startsWith(WAIT_OWNER_TEXT) || t.startsWith(ROLE_FAILED_TEXT)) pauseReason.set(ev.orchestra_id, clip(t, 200));
    }
    if (ev.message.kind === "system" && ev.message.text.startsWith("Жду одобрения команды")) {
      if (lastOrchestraState.get(ev.orchestra_id) === "team_approval") return;
      lastOrchestraState.set(ev.orchestra_id, "team_approval");
      emit({
        kind: "orchestra_waiting",
        project_id: ev.project_id,
        title: `Оркестр №${ev.orchestra_id} ждёт одобрения команды`,
        text: ev.message.text,
        url: `/p/${ev.project_id}/orchestras/${ev.orchestra_id}`,
      });
    }
  }

  function onPlanChanged(ev: Extract<ServerEvent, { type: "plan.changed" }>): void {
    const pl = ev.plan;
    if (findBuildByPlan(db, pl.id)) return;
    if (pl.status === "ready") {
      if (lastPlanState.get(pl.id) === "ready") return;
      lastPlanState.set(pl.id, "ready");
      emit({
        kind: "ready_to_accept",
        project_id: ev.project_id,
        title: `План №${pl.id} готов к утверждению`,
        text: clip(pl.title || pl.goal, 200),
        url: `/p/${ev.project_id}/plans/${pl.id}`,
      });
      return;
    }
    if (pl.status === "failed") {
      if (lastPlanState.get(pl.id) === "failed") return;
      lastPlanState.set(pl.id, "failed");
      emit({
        kind: "failed",
        project_id: ev.project_id,
        title: `План №${pl.id} не собран`,
        text: clip(pl.error || pl.goal, 200),
        url: `/p/${ev.project_id}/plans/${pl.id}`,
      });
      return;
    }
    lastPlanState.set(pl.id, pl.status);
  }

  function onEvent(ev: ServerEvent): void {
    if (ev.type === "notification") return;
    switch (ev.type) {
      case "task.event":
        onTaskEvent(ev);
        break;
      case "run.event":
        if (ev.event.type === "end" && ev.event.error) {
          runEndErrors.set(ev.run_id, ev.event.error);
          if (runEndErrors.size > 500) {
            const first = runEndErrors.keys().next().value;
            if (first !== undefined) runEndErrors.delete(first);
          }
        }
        break;
      case "run.finished":
        onRunFinished(ev);
        break;
      case "runner.state":
        onRunnerState(ev);
        break;
      case "orchestra.changed":
        onOrchestraChanged(ev);
        break;
      case "orchestra.message":
        onOrchestraMessage(ev);
        break;
      case "plan.changed":
        onPlanChanged(ev);
        break;
      case "room.topic": {
        // чат команды: вывод обсуждения и эскалация обращения — владельцу, ссылка на тему
        const n = roomTopicNotice(db, ev.project_id, ev.topic, lastTopicStatus.get(ev.topic.id));
        lastTopicStatus.set(ev.topic.id, ev.topic.status);
        if (n) emit(n);
        break;
      }
      default:
        break;
    }
  }

  const unsubscribe = bus.on(onEvent);

  return {
    channels,
    dispose(): void {
      unsubscribe();
    },
  };
}
