import { useSyncExternalStore } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { ServerEventSchema } from "@sheberhana/shared";
import type { ChatCritiqueState, ChatTurnState, ChatView, NotificationPage, NotificationUnreadCount, RunStep, ServerEvent, Task, TaskDetailWithRunStep, TaskWithRunStep } from "@sheberhana/shared";
import { qk } from "./api.ts";

/** Сколько последних уведомлений держит колокольчик в шапке. */
export const RECENT_LIMIT = 20;

/** Минимум WebSocket, который нужен клиенту событий (подходит и настоящий, и `FakeSocket` из тестов). */
export interface SocketLike {
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  close(): void;
}
export type SocketCtor = new (url: string) => SocketLike;

export type EventsStatus = "online" | "offline";

const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 10_000;

// --- подписчики на все события (живой лог и т. п.)

const listeners = new Set<(e: ServerEvent) => void>();

/** Подписка на каждое разобранное событие сервиса; возвращает отписку. */
export function subscribeEvents(fn: (e: ServerEvent) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

// --- состояние связи

let status: EventsStatus = "offline";
const statusListeners = new Set<() => void>();

function setStatus(next: EventsStatus): void {
  if (status === next) return;
  status = next;
  for (const fn of statusListeners) fn();
}

function subscribeStatus(fn: () => void): () => void {
  statusListeners.add(fn);
  return () => {
    statusListeners.delete(fn);
  };
}

export function getEventsStatus(): EventsStatus {
  return status;
}

/** `"online"`, пока сокет событий открыт. */
export function useEventsStatus(): EventsStatus {
  return useSyncExternalStore(subscribeStatus, getEventsStatus, getEventsStatus);
}

// --- кэш

function upsertTask(list: TaskWithRunStep[] | undefined, task: Task): TaskWithRunStep[] | undefined {
  if (!list) return list;
  const i = list.findIndex((t) => t.id === task.id);
  if (i < 0) return [...list, task];
  const next = list.slice();
  // событие задачи шага не несёт: пока задача в работе, держим последний известный
  const step = task.status === "work" ? list[i]!.last_step : undefined;
  next[i] = step ? { ...task, last_step: step } : task;
  return next;
}

/** Поставить (`step`) или убрать (`null`) последний шаг живого запуска у задачи во всех загруженных списках и в карточке. */
function setTaskStep(client: QueryClient, pid: number, id: string, step: RunStep | null): void {
  const patch = <T extends TaskWithRunStep>(t: T): T => {
    if (!step && !t.last_step) return t;
    const { last_step: _old, ...rest } = t;
    return (step ? { ...rest, last_step: step } : rest) as T;
  };
  const inList = (old: TaskWithRunStep[] | undefined) =>
    old?.some((t) => t.project_id === pid && t.id === id) ? old.map((t) => (t.project_id === pid && t.id === id ? patch(t) : t)) : old;
  client.setQueryData<TaskWithRunStep[]>(qk.tasks(pid), inList);
  client.setQueryData<TaskWithRunStep[]>(qk.allTasks(), inList);
  client.setQueryData<TaskDetailWithRunStep>(qk.task(pid, id), (old) => (old ? patch(old) : old));
}

/** Префикс видов карточек всех чатов проекта (`qk.chatLinks(pid, id)`). */
const chatLinksOf = (pid: number) => ["chats", pid, "links"] as const;

/** Шапка чатов проекта (этап, «влито N из M») и списки: пересчитываются на сервере, браузер их не считает. */
function invalidateChatHeaders(client: QueryClient, pid: number): void {
  void client.invalidateQueries({ queryKey: ["chats", pid, "chat"] });
  void client.invalidateQueries({ queryKey: ["chats", pid, "list"] });
}

/** Применить событие к кэшу запросов. Панель (`["dashboard"]`: обзор, лента, «ждёт меня») — по всем, кроме потока лога. */
export function applyEvent(client: QueryClient, e: ServerEvent): void {
  switch (e.type) {
    case "task.changed":
      client.setQueryData<TaskWithRunStep[]>(qk.tasks(e.project_id), (old) => upsertTask(old, e.task));
      client.setQueryData<TaskWithRunStep[]>(qk.allTasks(), (old) => upsertTask(old, e.task));
      void client.invalidateQueries({ queryKey: qk.task(e.project_id, e.task.id) });
      void client.invalidateQueries({ queryKey: qk.dashboard() });
      // статус и вопрос задачи в карточках чатов проекта
      void client.invalidateQueries({ queryKey: chatLinksOf(e.project_id) });
      invalidateChatHeaders(client, e.project_id);
      break;
    case "task.event":
      void client.invalidateQueries({ queryKey: qk.task(e.project_id, e.task_id) });
      void client.invalidateQueries({ queryKey: qk.dashboard() });
      break;
    case "run.started":
    case "run.finished": {
      const pid = e.run.project_id;
      // запуск кончился — шага больше нет, даже если событие `run.step: null` потерялось
      if (e.type === "run.finished" && e.run.task_id) setTaskStep(client, pid, e.run.task_id, null);
      void client.invalidateQueries({ queryKey: ["runs", pid] });
      void client.invalidateQueries({ queryKey: qk.runners(pid) });
      void client.invalidateQueries({ queryKey: ["usage"] });
      void client.invalidateQueries({ queryKey: qk.allRunners() });
      void client.invalidateQueries({ queryKey: qk.dashboard() });
      break;
    }
    case "runner.state":
      void client.invalidateQueries({ queryKey: qk.runners(e.project_id) });
      void client.invalidateQueries({ queryKey: qk.allRunners() });
      void client.invalidateQueries({ queryKey: qk.dashboard() });
      break;
    case "plan.changed":
      void client.invalidateQueries({ queryKey: qk.plans(e.project_id) });
      void client.invalidateQueries({ queryKey: qk.tasks(e.project_id) });
      void client.invalidateQueries({ queryKey: qk.allTasks() });
      void client.invalidateQueries({ queryKey: qk.dashboard() });
      void client.invalidateQueries({ queryKey: chatLinksOf(e.project_id) });
      invalidateChatHeaders(client, e.project_id);
      break;
    case "kb.changed":
      void client.invalidateQueries({ queryKey: qk.kb(e.project_id) });
      void client.invalidateQueries({ queryKey: qk.plans(e.project_id) });
      void client.invalidateQueries({ queryKey: qk.dashboard() });
      break;
    case "orchestra.changed":
      void client.invalidateQueries({ queryKey: qk.orchestras(e.project_id) });
      void client.invalidateQueries({ queryKey: ["orchestra", e.orchestra.id] });
      break;
    case "orchestra.message":
      void client.invalidateQueries({ queryKey: ["orchestra", e.orchestra_id] });
      break;
    case "orchestra.typing":
      // кто пишет — страница оркестра слушает сама через subscribeEvents
      break;
    case "notification": {
      const n = e.notification;
      // повтор того же события (уже есть в списке) счётчик не трогает
      const dup = client.getQueryData<NotificationPage>(qk.notificationsRecent())?.items.some((x) => x.id === n.id) ?? false;
      if (!dup) {
        client.setQueryData<NotificationPage>(qk.notificationsRecent(), (old) =>
          old ? { ...old, items: [n, ...old.items].slice(0, RECENT_LIMIT) } : old,
        );
      }
      if (!n.read && !dup) {
        client.setQueryData<NotificationUnreadCount>(qk.notificationsUnread(), (old) =>
          old ? { count: old.count + 1 } : old,
        );
      }
      void client.invalidateQueries({ queryKey: ["notifications", "feed"] });
      break;
    }
    case "run.step":
      if (e.task_id) setTaskStep(client, e.project_id, e.task_id, e.step);
      break;
    case "run.event":
      break;
    case "live.state":
      // окно «Терминал»: состояние живой сессии приходит целиком
      client.setQueryData(qk.live(e.project_id, e.task_id), e.session);
      break;
    case "chat.changed":
      // чат создан или переименован/архивирован: карточка — с места, списки проекта — заново;
      // роли чата (SPR-60) меняются тем же событием — перечитать их
      client.setQueryData<ChatView>(qk.chat(e.project_id, e.chat.id), (old) => (old ? { ...old, ...e.chat } : old));
      void client.invalidateQueries({ queryKey: ["chats", e.project_id, "list"] });
      void client.invalidateQueries({ queryKey: qk.chatRoles(e.project_id, e.chat.id) });
      break;
    case "chat.message":
      // новое сообщение: расход чата и порядок списков (по активности)
      void client.invalidateQueries({ queryKey: qk.chat(e.project_id, e.chat_id) });
      void client.invalidateQueries({ queryKey: ["chats", e.project_id, "list"] });
      break;
    case "chat.turn": {
      // состояние хода приходит целиком — кладём его в кэш как есть, без служебных полей события
      const { type: _type, project_id, ...turn } = e;
      client.setQueryData<ChatTurnState>(qk.chatTurn(project_id, turn.chat_id), turn);
      break;
    }
    case "chat.critique": {
      // критика ролей (SPR-60): какие роли пишут — целиком, как ход основной модели
      const { type: _type, project_id, ...state } = e;
      client.setQueryData<ChatCritiqueState>(qk.chatCritique(project_id, state.chat_id), state);
      break;
    }
    case "chat.step":
      // шаги живого ответа слушает страница чата сама через subscribeEvents — в кэш не пишем
      break;
    case "chat.cards":
      // связь или подтверждение чата изменились — карточки перечитают вид одним запросом
      void client.invalidateQueries({ queryKey: qk.chatLinks(e.project_id, e.chat_id) });
      break;
  }
}

function defaultUrl(): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/api/events`;
}

/**
 * Подключиться к `/api/events`: события обновляют кэш и уходят подписчикам `subscribeEvents`.
 * Обрыв — переподключение через 1 с, удваивая до 10 с; после переподключения кэш перечитывается целиком.
 * Токен не нужен: в разработке его ставит прокси Vite, в сборке — сервис, раздающий сайт.
 */
export function connectEvents(
  client: QueryClient,
  opts: { WebSocketImpl?: SocketCtor; url?: string } = {},
): () => void {
  const Impl: SocketCtor = opts.WebSocketImpl ?? (WebSocket as unknown as SocketCtor);
  const url = opts.url ?? defaultUrl();
  let socket: SocketLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let delay = RETRY_FIRST_MS;
  let wasOpen = false;
  let closed = false;

  function open(): void {
    const s = new Impl(url);
    socket = s;
    s.onopen = () => {
      if (closed || socket !== s) return;
      delay = RETRY_FIRST_MS;
      setStatus("online");
      if (wasOpen) void client.invalidateQueries();
      wasOpen = true;
    };
    s.onmessage = (ev) => {
      if (closed || socket !== s) return;
      let raw: unknown;
      try {
        raw = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      const parsed = ServerEventSchema.safeParse(raw);
      if (!parsed.success) return;
      applyEvent(client, parsed.data);
      for (const fn of [...listeners]) fn(parsed.data);
    };
    s.onerror = () => {
      // за ошибкой всегда следует close — переподключение там
    };
    s.onclose = () => {
      if (closed || socket !== s) return;
      socket = null;
      setStatus("offline");
      timer = setTimeout(() => {
        timer = null;
        open();
      }, delay);
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    };
  }

  open();

  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    const s = socket;
    socket = null;
    s?.close();
    setStatus("offline");
  };
}
