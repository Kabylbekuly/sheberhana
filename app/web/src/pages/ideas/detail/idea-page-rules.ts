import type { Idea, Run, Task, Usage } from "@sheberhana/shared";
import { chatUrl } from "../../chats/labels.ts";
import { taskUrl } from "../../dashboard/labels.tsx";
import { orchestraUrl } from "../../orchestra/labels.tsx";
import { planUrl } from "../../plans/labels.tsx";

/** Адрес страницы идеи: ключ `orchestra:6` / `plan:3` из `GET /api/ideas`. */
export function ideaPageUrl(key: string): string {
  return `/ideas/${encodeURIComponent(key)}`;
}

/** Где идёт обсуждение: оркестр, если чат передан, иначе чат. */
function talkUrl(i: Idea): string | null {
  const { chat, orchestra } = i.links;
  if (orchestra !== null) return orchestraUrl(i.project_id, orchestra);
  if (chat !== null) return chatUrl(i.project_id, chat);
  return null;
}

/** Задачи плана, которые считаются: без черновиков и архива. */
export function liveTasks(tasks: Task[]): Task[] {
  return tasks.filter((t) => t.status !== "draft" && t.status !== "old");
}

/** «Что сейчас»: одна фраза и одна главная кнопка. */
export interface IdeaNow {
  text: string;
  label: string;
  to: string;
}

/**
 * Что сейчас и что нужно от владельца. Сначала — чего ждёт идея (`waiting`): Ответить / Одобрить итог /
 * Одобрить команду / Утвердить план / Разобраться. Иначе по задачам плана: закрытая и не влитая — «Влить»;
 * всё влито — «Оценить» работу. Иначе — что происходит, и кнопка «Смотреть ход».
 */
export function ideaNow(i: Idea, tasks: Task[] | null): IdeaNow {
  const pid = i.project_id;
  const talk = talkUrl(i);
  const plan = i.links.plan !== null ? planUrl(pid, i.links.plan) : null;
  const fallback = talk ?? plan ?? `/p/${pid}`;
  const w = i.waiting;
  const said = w?.text.trim() ?? "";
  if (w) {
    switch (w.kind) {
      case "owner_question":
        return { text: said || "Роли задали вам вопрос и ждут ответа.", label: "Ответить", to: talk ?? fallback };
      case "summary":
        return { text: "Итог обсуждения готов: одобрите его или продолжите обсуждение.", label: "Одобрить итог", to: talk ?? fallback };
      case "team_approval":
        return { text: "Оркестр собрал команду — одобрите её, чтобы начать.", label: "Одобрить команду", to: talk ?? fallback };
      case "plan_approval":
        return { text: "План готов: проверьте задачи и утвердите — тогда они попадут на доску.", label: "Утвердить план", to: plan ?? fallback };
      case "role_failed":
        return { text: said || "Одна из ролей сбоит — решите, что делать.", label: "Разобраться", to: talk ?? fallback };
      case "failed":
        return { text: said || "Произошёл сбой — посмотрите причину.", label: "Посмотреть сбой", to: talk ?? plan ?? fallback };
    }
  }
  const list = tasks ? liveTasks(tasks) : [];
  const unmerged = list.find((t) => t.status === "done" && !t.merged);
  if (unmerged) {
    return { text: `Задача ${unmerged.id} закрыта и ждёт слияния.`, label: "Влить", to: taskUrl(pid, unmerged.id) };
  }
  if (i.stage === "done") {
    const main = i.links.main_task ?? list[0]?.id ?? null;
    if (main) return { text: "Всё влито. Оцените работу исполнителей.", label: "Оценить", to: taskUrl(pid, main) };
    return { text: "Идея готова. От вас ничего не нужно.", label: "Открыть", to: fallback };
  }
  switch (i.stage) {
    case "discuss":
      return { text: "Роли обсуждают идею. От вас ничего не нужно.", label: "Смотреть ход", to: talk ?? fallback };
    case "summary":
      return { text: "Итог обсуждения готов.", label: "Открыть итог", to: talk ?? fallback };
    case "plan":
      return { text: "Lead пишет план задач. От вас ничего не нужно.", label: "Смотреть ход", to: plan ?? fallback };
    case "tasks":
      return {
        text: `Исполнители делают задачи: влито ${i.tasks_merged} из ${i.tasks_total}. От вас ничего не нужно.`,
        label: "Смотреть задачи",
        to: plan ?? fallback,
      };
    case "stopped":
      return { text: "Идея остановлена.", label: "Открыть", to: fallback };
    case "failed":
      return { text: "Произошёл сбой — посмотрите причину.", label: "Посмотреть сбой", to: fallback };
  }
  return { text: "", label: "Открыть", to: fallback };
}

/** Вкладки страницы идеи. */
export type IdeaTab = "talk" | "summary" | "plan" | "tasks" | "result";

export const IDEA_TABS: { id: IdeaTab; title: string }[] = [
  { id: "talk", title: "Обсуждение" },
  { id: "summary", title: "Итог" },
  { id: "plan", title: "План" },
  { id: "tasks", title: "Задачи" },
  { id: "result", title: "Результат" },
];

/** Какие вкладки уже достижимы: до чего идея не дошла — серая и не нажимается. */
export function ideaTabsOn(i: Idea): Record<IdeaTab, boolean> {
  const talk = i.links.chat !== null || i.links.orchestra !== null;
  const plan = i.links.plan !== null;
  return {
    talk,
    summary: i.outcome !== null || i.stage === "summary" || plan,
    plan,
    tasks: i.tasks_total > 0,
    result: i.tasks_merged > 0 || i.stage === "done",
  };
}

/** Вкладка по умолчанию: где идея сейчас. */
export function ideaDefaultTab(i: Idea): IdeaTab {
  const on = ideaTabsOn(i);
  if (i.waiting?.kind === "plan_approval" && on.plan) return "plan";
  if (i.stage === "done" && on.result) return "result";
  if (i.stage === "tasks" && on.tasks) return "tasks";
  if (i.stage === "plan" && on.plan) return "plan";
  if (i.stage === "summary" && on.summary) return "summary";
  if (on.talk) return "talk";
  return on.plan ? "plan" : "talk";
}

/** «Результат»: что влито и что не вошло. */
export function splitResult(tasks: Task[]): { merged: Task[]; left: Task[] } {
  const list = liveTasks(tasks);
  return { merged: list.filter((t) => !!t.merged), left: list.filter((t) => !t.merged) };
}

/** Почему задача не вошла — понятным языком. */
export function leftReason(t: Task): string {
  switch (t.status) {
    case "done":
      return "закрыта, не влита";
    case "hold":
      return t.hold_reason ? `на паузе: ${t.hold_reason}` : "на паузе";
    case "work":
      return "в работе";
    case "review":
      return "на проверке";
    case "new":
      return "ещё не взята";
    default:
      return t.status;
  }
}

/** Разбивка цены идеи, $. `null` — часть ещё грузится или её нет. */
export interface IdeaCost {
  chat: number | null;
  orchestra: number | null;
  lead: number | null;
  tasks: number;
  checks: number;
}

/** Запуски задач плана: проверки (reviewer) отдельно от работы исполнителей. */
export function runsCost(runs: { run: Run; usage: Usage | null }[]): { tasks: number; checks: number } {
  let tasks = 0;
  let checks = 0;
  for (const r of runs) {
    const c = r.usage?.cost_usd ?? 0;
    if (r.run.role === "reviewer") checks += c;
    else tasks += c;
  }
  return { tasks, checks };
}
