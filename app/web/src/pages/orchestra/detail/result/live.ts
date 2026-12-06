import { SWARM_ASSEMBLE_SUFFIX, type OrchestraMessage, type OrchestraRole, type Task } from "@sheberhana/shared";
import { t } from "@/i18n";

/**
 * Растущий итог чата: считается на сайте из сообщений сборки по тому же правилу,
 * что и `buildSummaryText` сервиса (`app/server/src/orchestra/rounds.ts`).
 */

/** Решение из чата: что решили и кто. */
export type LiveDecision = { id: number; text: string; who: string };
/** Поручение «кто что делает»: кому (названия ролей или «все»), что и кто поручил. */
export type LiveAssignment = { id: number; to: string; text: string; who: string };
/** Открытый вопрос: кому, что, кто спросил; `blocking` — чат ждёт ответа. */
export type LiveQuestion = { id: number; to: string; text: string; who: string; blocking: boolean };

function namer(roles: OrchestraRole[]) {
  const title = (k: string) => roles.find((r) => r.key === k)?.title ?? k;
  const who = (m: OrchestraMessage) =>
    m.author === "owner" ? t("владелец") : m.author === "orchestrator" ? t("оркестр") : title(m.author);
  return { title, who };
}

/** Решения чата (`kind: decision`) по порядку. */
export function decisionsOf(messages: OrchestraMessage[], roles: OrchestraRole[]): LiveDecision[] {
  const { who } = namer(roles);
  return messages.filter((m) => m.kind === "decision").map((m) => ({ id: m.id, text: m.text, who: who(m) }));
}

/** Поручения (`kind: task`): кому — названия ролей из `to`, пусто — «все». */
export function assignmentsOf(messages: OrchestraMessage[], roles: OrchestraRole[]): LiveAssignment[] {
  const { title, who } = namer(roles);
  return messages
    .filter((m) => m.kind === "task")
    .map((m) => ({
      id: m.id,
      to: m.to.length > 0 ? m.to.map(title).join(", ") : t("все"),
      text: m.text,
      who: who(m),
    }));
}

/**
 * Открытые вопросы: `question`, который блокирует чат или адресован владельцу,
 * и на который владелец ещё не ответил (`reply_to` его сообщения).
 */
export function openQuestionsOf(messages: OrchestraMessage[], roles: OrchestraRole[]): LiveQuestion[] {
  const { title, who } = namer(roles);
  const answered = new Set(messages.filter((m) => m.author === "owner" && m.reply_to !== null).map((m) => m.reply_to));
  return messages
    .filter((m) => m.kind === "question" && !answered.has(m.id) && (m.blocking || m.to.includes("owner")))
    .map((m) => ({
      id: m.id,
      to: m.to.includes("owner") ? t("владельцу") : m.to.map(title).join(", "),
      text: m.text,
      who: who(m),
      blocking: m.blocking,
    }));
}

/** Путь из `scope` про сайт: есть часть пути `web`, `front…`, `client` или `ui`. */
const FRONT_PATH = /(^|[/._-])(web|front[a-z]*|client|ui)([/._-]|$)/i;

export function isFrontendTask(task: Pick<Task, "scope">): boolean {
  return task.scope.some((p) => FRONT_PATH.test(p));
}

export type SplitTasks = { backend: Task[]; frontend: Task[]; assemble: Task[] };

/**
 * Задачи итога по колонкам: сборочная (ID кончается на `SWARM_ASSEMBLE_SUFFIX`) и главная (`mainId`
 * или родитель других задач плана) — в `assemble`; остальные — «фронтенд», если в `scope` есть путь сайта, иначе «бэкенд».
 */
export function splitTasks(tasks: Task[], mainId: string | null = null): SplitTasks {
  const parents = new Set(tasks.map((task) => task.parent_id).filter((p): p is string => p !== undefined));
  const out: SplitTasks = { backend: [], frontend: [], assemble: [] };
  for (const task of tasks) {
    if (task.id.endsWith(SWARM_ASSEMBLE_SUFFIX) || task.id === mainId || parents.has(task.id)) out.assemble.push(task);
    else if (isFrontendTask(task)) out.frontend.push(task);
    else out.backend.push(task);
  }
  return out;
}
