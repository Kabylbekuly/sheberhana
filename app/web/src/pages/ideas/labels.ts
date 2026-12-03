import type { Idea, IdeaStage, IdeaWaitingKind } from "@sheberhana/shared";
import { chatUrl } from "../chats/labels.ts";
import { orchestraUrl } from "../orchestra/labels.tsx";
import { planUrl } from "../plans/labels.tsx";

/** Группа строки на странице «Идеи». */
export type IdeaGroup = "waiting" | "active" | "done";

export const IDEA_GROUPS: { id: IdeaGroup; title: string }[] = [
  { id: "waiting", title: "Ждёт вас" },
  { id: "active", title: "Идёт" },
  { id: "done", title: "Готово" },
];

/** Ждёт владельца — «Ждёт вас»; готовая или остановленная — «Готово»; остальное — «Идёт». */
export function ideaGroup(i: Idea): IdeaGroup {
  if (i.waiting !== null) return "waiting";
  if (i.stage === "done" || i.stage === "stopped") return "done";
  return "active";
}

/** Вид идеи для фильтра: с чего она началась. */
export type IdeaKind = "chat" | "orchestra" | "plan";

export const IDEA_KINDS: { value: IdeaKind; label: string }[] = [
  { value: "chat", label: "Чаты" },
  { value: "orchestra", label: "Оркестры" },
  { value: "plan", label: "Планы и задачи" },
];

export function ideaKind(i: Idea): IdeaKind {
  if (i.links.chat !== null) return "chat";
  if (i.links.orchestra !== null) return "orchestra";
  return "plan";
}

export const isIdeaKind = (s: string | null): s is IdeaKind => s === "chat" || s === "orchestra" || s === "plan";

/** Тон бейджа: ждёт владельца, сбой, работает, закончено. */
export type IdeaTone = "attention" | "failed" | "live" | "muted";

const WAITING_TEXT: Record<IdeaWaitingKind, string> = {
  owner_question: "Ждёт вашего ответа",
  summary: "Итог готов — решите",
  team_approval: "Одобрите команду",
  plan_approval: "План готов — одобрите",
  role_failed: "Роль сбоит — решите",
  failed: "Сбой",
};

const STAGE_TEXT: Record<IdeaStage, string> = {
  discuss: "Обсуждают…",
  summary: "Итог готов",
  plan: "Пишется план…",
  tasks: "Задачи в работе",
  done: "Готово",
  failed: "Сбой",
  stopped: "Остановлена",
};

/**
 * Бейдж понятным языком: чего ждёт от владельца, иначе — что сейчас происходит.
 * Чат, переданный в оркестр, говорит об этом: «Передан в оркестр №6 · сбой».
 */
export function ideaBadge(i: Idea): { text: string; tone: IdeaTone } {
  const passed = i.links.chat !== null && i.links.orchestra !== null ? `Передан в оркестр №${i.links.orchestra}` : null;
  if (i.waiting) {
    if (i.waiting.kind === "failed") return { text: passed ? `${passed} · сбой` : "Сбой — разберитесь", tone: "failed" };
    return { text: WAITING_TEXT[i.waiting.kind], tone: "attention" };
  }
  const text = STAGE_TEXT[i.stage];
  const tone: IdeaTone = i.stage === "failed" ? "failed" : i.stage === "done" || i.stage === "stopped" ? "muted" : "live";
  return { text: passed ? `${passed} · ${text.toLowerCase()}` : text, tone };
}

/** Вторая строка: вопрос владельцу (или чего ждёт), иначе вывод итога, иначе последняя реплика. */
export function ideaLine(i: Idea): { label: string; text: string } | null {
  if (i.waiting && i.waiting.text.trim()) return { label: i.waiting.kind === "owner_question" ? "Вопрос" : "Нужно", text: i.waiting.text };
  if (i.outcome) return { label: "Вывод", text: i.outcome };
  if (i.last) return { label: i.last.author, text: i.last.text };
  return null;
}

/** Подтверждение архивации — одной строкой. */
export const IDEA_ARCHIVE_CONFIRM =
  "Идея уйдёт в архив: из списка и «Ждёт меня». Чат, план, задачи и расход сохранятся. Вернуть можно из «Архива».";

/** Дата архивации `YYYY-MM-DD HH:MM[:SS]` → `01.12.2026`; не разобралась — как есть. */
export function ideaArchivedDate(at: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(at);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : at;
}

/** «В архиве с 01.12.2026»; не в архиве — null. */
export function ideaArchivedLine(i: Idea): string | null {
  return i.archived_at ? `В архиве с ${ideaArchivedDate(i.archived_at)}` : null;
}

/** Этапы на полосе строки. */
export const IDEA_STEPS = ["Обсуждение", "Итог", "План", "Задачи", "Готово"] as const;

const STEP_OF: Partial<Record<IdeaStage, number>> = { discuss: 0, summary: 1, plan: 2, tasks: 3, done: 4 };

/**
 * Номер текущего этапа полосы (0–4). У сбоя и остановки этап выводится из того, до чего идея дошла:
 * есть задачи — «Задачи», есть план — «План», есть вывод — «Итог», иначе — «Обсуждение».
 */
export function ideaStep(i: Idea): number {
  const s = STEP_OF[i.stage];
  if (s !== undefined) return s;
  if (i.tasks_total > 0) return 3;
  if (i.links.plan !== null) return 2;
  if (i.outcome !== null) return 1;
  return 0;
}

/**
 * Куда ведёт строка: туда, где владелец может действовать. План на одобрении — план;
 * иначе оркестр, затем чат; план без оркестра — план.
 */
export function ideaUrl(i: Idea): string {
  const { chat, orchestra, plan } = i.links;
  const pid = i.project_id;
  if (i.waiting?.kind === "plan_approval" && plan !== null) return planUrl(pid, plan);
  if (orchestra !== null) return orchestraUrl(pid, orchestra);
  if (chat !== null) return chatUrl(pid, chat);
  if (plan !== null) return planUrl(pid, plan);
  return `/p/${pid}`;
}
