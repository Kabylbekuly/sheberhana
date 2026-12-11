import type { AttentionKind, FeedKind, ProjectState } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

/**
 * Общие подписи и метки блоков панели. Блоки их импортируют и не меняют.
 * Значения — русские строки, они же ключи словаря: блок переводит подпись при показе — `t(FEED_KIND_LABEL[kind])`.
 */

export const PROJECT_STATE_LABEL: Record<ProjectState, string> = {
  working: "работает",
  waiting: "ждёт меня",
  idle: "отдыхает",
  error: "ошибка",
};

/** Цвет точки состояния — токены темы, различимы в светлой и тёмной. */
const PROJECT_STATE_DOT: Record<ProjectState, string> = {
  working: "bg-success",
  waiting: "bg-warning",
  idle: "bg-muted-foreground",
  error: "bg-destructive",
};

/** Состояние проекта: цветная точка и подпись рядом (не только цветом). */
export function ProjectStateDot({ state, className }: { state: ProjectState; className?: string }) {
  return (
    <span data-state={state} className={cn("inline-flex items-center gap-1.5 text-xs text-muted-foreground", className)}>
      <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", PROJECT_STATE_DOT[state])} />
      <span>{t(PROJECT_STATE_LABEL[state])}</span>
    </span>
  );
}

export const FEED_KIND_LABEL: Record<FeedKind, string> = {
  created: "создана",
  ready: "снят черновик",
  take: "взял",
  release: "вернул в очередь",
  note: "заметка",
  usage: "расход",
  hold: "пауза",
  hold_owner: "пауза владельцем",
  hold_auto: "техническая пауза",
  resume: "снята пауза",
  check_failed: "проверка не прошла",
  done: "готово",
  to_review: "на проверку",
  review_take: "взял на проверку",
  review_release: "снят проверяющий",
  approve: "одобрил",
  reject: "вернул",
  merged: "влито",
  bounced: "возврат при слиянии",
  archived: "в архив",
  owner_return: "вернул владелец",
  import: "импорт",
  run_started: "запуск начат",
  run_finished: "запуск закончен",
  budget_stop: "остановлен по потолку",
};

export const ATTENTION_KIND_LABEL: Record<AttentionKind, string> = {
  question: "вопрос",
  plan_ready: "план ждёт утверждения",
  kb_question: "вопрос владельцу",
  idea_waiting: "идея ждёт ответа",
  mcp_request: "внешний ИИ просит",
  room_waiting: "ждёт в чате",
  fuse: "предохранитель",
  git_guard: "подтвердить настройку git",
  bounced: "возврат из слияния",
  check_failed: "проверка не прошла",
  plan_failed: "планирование не удалось",
  hold: "пауза",
  engine_limit: "лимит движка",
  cli_outdated: "CLI устарел",
  run_silent: "нет вывода",
  budget_stop: "потолок расхода",
  automation_off: "автоматизация выключена",
  cost_drift: "цена расходится с ccusage",
  backup_failed: "копия базы не прошла",
  unmerged: "не влита",
  review_waiting: "ждёт проверяющего",
  stalled: "сбой исполнителя",
};

/** Доска проекта. */
export const projectUrl = (pid: number): string => `/p/${pid}`;

/** Карточка задачи проекта. */
export const taskUrl = (pid: number, id: string): string => `/p/${pid}/tasks/${encodeURIComponent(id)}`;
