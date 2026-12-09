import type { DatabaseSync } from "node:sqlite";
import { AUTOPILOT_NEVER, AUTOPILOT_NOTIFY_ONLY, isFreeScope } from "@sheberhana/shared";
import type { AttentionItem, AttentionKind, AutopilotActionKind, AutopilotDecision, AutopilotSettings, Task, TaskEvent } from "@sheberhana/shared";
import { eventKind } from "../core/event-kind.ts";
import { isBlocking } from "../core/lenses-text.ts";
import { findingOwner, isMerged } from "../core/rules.ts";
import { getQuestion, listQuestions } from "../db/kb.ts";
import { getPlan } from "../db/plans.ts";
import { getProject } from "../db/projects.ts";
import { effectiveRouting, getProjectRouting, getRouting } from "../db/routing.ts";
import { getTask, getTaskDetail, getTaskFindings, listPlanTasks, listTasks } from "../db/tasks.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { planDetail } from "../planning/view.ts";
import { fallbackLinks, linkIndex } from "../runner/fallback.ts";
import { ENV_RETRY_MAX } from "./act-env.ts";
import { classifyHold } from "./hold-classify.ts";
import { askerOf, forbiddenTopic, pickJudge } from "./judge-rules.ts";

// Решение автопилота по одному пункту «Ждёт меня»: какое действие сделать или почему оставить владельцу.
// Только чтение базы: действия исполняют ACT-модули (act-retry.ts и др.).

export type DecideResult = { decision: AutopilotDecision } | { leave: string };

export type DecideEngines = Record<string, Pick<EngineAdapter, "paid">>;

const NEVER = new Set<AttentionKind>(AUTOPILOT_NEVER);
const NOTIFY_ONLY = new Set<AttentionKind>(AUTOPILOT_NOTIFY_ONLY);

const LEAD_RE = /\(lead:\s*([^()\n]*?)\s*,\s*задача не ждёт\)/g;
const LEAD_CHOICE_MAX = 120;
/** Вопросы плана, которые записал техлид (planner-collect.ts LEAD). */
const LEAD_ASKER = "lead";
const LOOKS_DONE_RE = /вышел, не закрыв задачу: работа выглядит сделанной/;
const RETRY_IMPOSSIBLE = "повтор невозможен";
const REVIEW_MAX_RE = /SHEBER_REVIEW_MAX/;

/**
 * Выбор техлида из текста вопроса: «… (lead: X, задача не ждёт)» — ровно одна пометка, в конце текста,
 * выбор одной строкой до 120 символов. Иначе (нет пометки, их несколько, пометка в середине) — null:
 * спорный текст решает владелец.
 */
export function leadChoice(text: string): string | null {
  const marks = [...text.matchAll(LEAD_RE)];
  if (marks.length !== 1) return null;
  const m = marks[0]!;
  if (m.index + m[0].length !== text.trimEnd().length) return null;
  const v = m[1]!.trim();
  return v === "" || v.length > LEAD_CHOICE_MAX ? null : v;
}

/** Ключ пункта: новое состояние (время) даёт новый ключ. */
export function itemKey(item: AttentionItem): string {
  // у вопроса базы бывает и plan_id — ключ по самому вопросу
  const id = item.task_id ?? (item.kind === "kb_question" ? item.question_id : item.plan_id) ?? item.question_id ?? "";
  return `${item.kind}:${id}:${item.time}`;
}

const leave = (reason: string): DecideResult => ({ leave: reason });

function act(item: AttentionItem, action: AutopilotActionKind, reason: string, extra: Partial<AutopilotDecision> = {}): DecideResult {
  const decision: AutopilotDecision = {
    action,
    item_kind: item.kind,
    item_key: itemKey(item),
    project_id: item.project_id,
    ...(item.task_id ? { task_id: item.task_id } : {}),
    ...(item.plan_id !== undefined ? { plan_id: item.plan_id } : {}),
    ...(item.question_id !== undefined ? { question_id: item.question_id } : {}),
    reason,
    ...extra,
  };
  return { decision };
}

function kindOf(e: TaskEvent): string {
  return e.kind ?? eventKind(e.text, e.who);
}

function kbQuestion(db: DatabaseSync, item: AttentionItem): DecideResult {
  if (item.question_id === undefined) return leave("в пункте нет вопроса");
  const q = getQuestion(db, item.question_id);
  if (!q || q.project_id !== item.project_id) return leave(`вопрос №${item.question_id} не найден`);
  if (q.status !== "open") return leave(`вопрос №${q.id} уже не открыт`);
  // пометку «lead: …» принимаем только в вопросе плана, который записал сам техлид
  if (q.asked_by !== LEAD_ASKER || q.plan_id === null) return leave("вопрос задал не техлид плана — нужен ответ владельца");
  const choice = leadChoice(q.text);
  if (choice === null) return leave("в вопросе нет выбора техлида — нужен ответ владельца");
  return act(item, "answer_kb_question", `техлид уже выбрал: ${choice}`, {
    answer: `Принят выбор техлида: ${choice} (ответ автопилота, владелец не подтверждал)`,
  });
}

/** Вопрос исполнителя: судья другого движка/модели при включённом «решать вопросы» (не зависит от enabled). */
function judgeQuestion(db: DatabaseSync, item: AttentionItem, settings: AutopilotSettings, engines: DecideEngines): DecideResult {
  if (settings.judge_questions === false) return leave("вопросы решает владелец (режим «решать вопросы» выключен)");
  if (!item.task_id) return leave("в пункте нет задачи");
  const task = getTask(db, item.project_id, item.task_id);
  if (!task) return leave(`${item.task_id} не найдена`);
  if (task.status !== "hold") return leave(`${task.id} уже не на паузе`);
  const question = item.question ?? "";
  if (question.trim() === "") return leave("в пункте нет текста вопроса");
  // «Ждёт меня» скрывает details служебных вопросов (attention.ts) — вопрос о разрешении команды узнаём из task_questions
  const row = db.prepare("SELECT details FROM task_questions WHERE project_id = ? AND task_id = ?").get(item.project_id, item.task_id) as
    | { details: string }
    | undefined;
  const topic = forbiddenTopic({ question, options: item.options ?? [], details: row?.details ?? "" });
  if (topic !== null) return leave(`тема для владельца: ${topic}`);
  const asker = askerOf(db, item.project_id, item.task_id);
  const pick = pickJudge(db, item.project_id, engines, asker);
  if (pick.judge === null) return leave(pick.reason);
  return act(item, "judge_answer", pick.reason, {
    engine: pick.judge.engine,
    ...(pick.judge.model !== null ? { model: pick.judge.model } : {}),
    ...(asker !== null ? { asker_engine: asker.engine } : {}),
    ...(asker?.model != null ? { asker_model: asker.model } : {}),
  });
}

/** Сколько retry_env по задаче уже было (отменённые и упавшие тоже считаются — как retriedStrong). */
function envRetries(db: DatabaseSync, pid: number, taskId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM autopilot_actions WHERE project_id = ? AND task_id = ? AND action = 'retry_env'")
    .get(pid, taskId) as { n: number };
  return Number(row.n);
}

/** Техлид для правки карточки: тот же выбор, что судья вопроса (другой движок/модель, чередование). */
function cardLead(db: DatabaseSync, pid: number, taskId: string, engines: DecideEngines): { engine: string; model?: string; reason: string } | { error: string } {
  const pick = pickJudge(db, pid, engines, askerOf(db, pid, taskId));
  if (pick.judge === null) return { error: pick.reason };
  return { engine: pick.judge.engine, ...(pick.judge.model !== null ? { model: pick.judge.model } : {}), reason: pick.reason };
}

/**
 * Маршрут паузы по её виду (classifyHold). rest — что делать с видами question/none: для вопроса исполнителя
 * это ветка судьи SPR-71, для прочих пауз — прежний отказ. Прежние ветки (предел возвратов, stalled) решает decide.
 */
function holdRoute(db: DatabaseSync, item: AttentionItem, task: Task, events: TaskEvent[], engines: DecideEngines, rest: DecideResult): DecideResult {
  // «Ждёт меня» скрывает details служебных вопросов — разрешение команды узнаём из task_questions
  const row = db.prepare("SELECT details FROM task_questions WHERE project_id = ? AND task_id = ?").get(item.project_id, task.id) as
    | { details: string }
    | undefined;
  const cls = classifyHold(item, events, row?.details ?? item.details ?? "");
  switch (cls.kind) {
    case "permission":
      return act(item, "judge_permission", cls.reason);
    case "env": {
      const n = envRetries(db, item.project_id, task.id);
      return n >= ENV_RETRY_MAX
        ? act(item, "repair_env", `${cls.reason} — повторов уже ${n} (предел ${ENV_RETRY_MAX}), нужна задача-починка`)
        : act(item, "retry_env", cls.reason);
    }
    case "card": {
      const lead = cardLead(db, item.project_id, task.id, engines);
      if ("error" in lead) return leave(lead.error);
      return act(item, "rewrite_card", `${cls.reason} — ${lead.reason}`, { engine: lead.engine, ...(lead.model !== undefined ? { model: lead.model } : {}) });
    }
    case "sandbox_check":
      return act(item, "recheck_sandbox", cls.reason);
    case "human":
      return act(item, "close_owner_todo", cls.reason);
    case "owner_only":
      return leave(`тема для владельца: ${cls.reason}`);
    default:
      return rest;
  }
}

/**
 * Задача в new с пустым scope: техлид сам заполнит карточку (rewrite_card). Ключ scope:<id>:<updated> —
 * правка карточки даёт новое состояние и новую попытку. Только чтение базы.
 */
export function decideScope(db: DatabaseSync, task: Task, settings: AutopilotSettings, engines: DecideEngines): DecideResult {
  if (settings.judge_questions === false) return leave("карточки решает владелец (режим «решать вопросы» выключен)");
  if (task.status !== "new" || task.owner || !isFreeScope(task.scope)) return leave(`${task.id} не в new с пустым scope`);
  const lead = cardLead(db, task.project_id, task.id, engines);
  if ("error" in lead) return leave(lead.error);
  return {
    decision: {
      action: "rewrite_card",
      item_kind: "hold",
      item_key: `scope:${task.id}:${task.updated}`,
      project_id: task.project_id,
      task_id: task.id,
      reason: `пустой scope — техлид заполнит карточку: ${lead.reason}`,
      engine: lead.engine,
      ...(lead.model !== undefined ? { model: lead.model } : {}),
    },
  };
}

function planReady(db: DatabaseSync, item: AttentionItem, settings: AutopilotSettings): DecideResult {
  if (item.plan_id === undefined) return leave("в пункте нет плана");
  const plan = getPlan(db, item.plan_id);
  if (!plan || plan.project_id !== item.project_id) return leave(`план №${item.plan_id} не найден`);
  if (plan.status !== "ready") return leave(`план №${plan.id} уже не ждёт утверждения`);
  const quick = plan.kind === "task";
  const count = listPlanTasks(db, plan.project_id, plan.id).length;
  if (!quick && count > settings.plan_max) return leave(`в плане ${count} задач — больше порога ${settings.plan_max}`);
  const open = listQuestions(db, plan.project_id, "open").filter((q) => q.plan_id === plan.id);
  if (open.length > 0) return leave(`у плана открытые вопросы: ${open.map((q) => `№${q.id}`).join(", ")}`);
  const errors = planDetail(db, plan).issues.filter((i) => i.level === "error");
  if (errors.length > 0) return leave(`у плана ошибки проверки: ${errors.map((i) => i.text).join("; ")}`);
  return act(item, "approve_plan", quick ? "быстрая задача без блокеров" : `план из ${count} задач без блокеров`);
}

/** Пауза после предела возвратов проверки: последнее событие паузы — hold_auto с SHEBER_REVIEW_MAX. */
function reviewMaxHold(events: TaskEvent[]): boolean {
  const last = events.findLast((e) => ["hold", "hold_auto", "hold_owner"].includes(kindOf(e)));
  return last !== undefined && kindOf(last) === "hold_auto" && REVIEW_MAX_RE.test(last.text);
}

/** Предки задачи по depends_on, транзитивно (без неё самой). */
function ancestors(task: Task, all: Task[]): Task[] {
  const byId = new Map(all.map((t) => [t.id, t]));
  const seen = new Set<string>([task.id]);
  const out: Task[] = [];
  const stack = [...task.depends_on];
  while (stack.length > 0) {
    const id = stack.pop()!.trim();
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    const t = byId.get(id);
    if (!t) continue;
    out.push(t);
    stack.push(...t.depends_on);
  }
  return out;
}

/** Источник, которому act-retry может вернуть работу: закрыт и не влит, или ещё в new. */
function returnable(t: Task): boolean {
  return (t.status === "done" && !isMerged(t)) || t.status === "new";
}

function retriedStrong(db: DatabaseSync, pid: number, taskId: string): boolean {
  // отменённые и упавшие тоже считаются: иначе каждое новое состояние пункта давало бы ещё одну попытку
  const row = db
    .prepare("SELECT 1 FROM autopilot_actions WHERE project_id = ? AND task_id = ? AND action = 'retry_strong' LIMIT 1")
    .get(pid, taskId);
  return row !== undefined;
}

function strongModel(db: DatabaseSync, pid: number): string | undefined {
  return effectiveRouting(getRouting(db), getProjectRouting(db, pid)).rules.hard.rule?.model;
}

function lensesStuck(db: DatabaseSync, item: AttentionItem, task: Task): DecideResult {
  const pid = item.project_id;
  const blocking = (getTaskFindings(db, pid, task.id) ?? []).filter(isBlocking);
  const outside = blocking.filter((f) => findingOwner(f.path, [task]) === null);
  if (blocking.length > 0 && outside.length === blocking.length) {
    const candidates = ancestors(task, listTasks(db, pid)).filter(returnable);
    const owners = blocking.map((f) => findingOwner(f.path, candidates));
    const src = owners[0];
    if (src && owners.every((o) => o?.id === src.id)) {
      const paths = [...new Set(blocking.map((f) => f.path))].join(", ");
      return act(item, "return_to_source", `находки по путям вне scope (${paths}) — их задача ${src.id}`, { source_task_id: src.id });
    }
  }
  if (retriedStrong(db, pid, task.id)) return leave("сильная модель уже пробовала");
  const model = strongModel(db, pid);
  if (!model) return leave("нет модели уровня «сложная» в маршрутизации");
  return act(item, "retry_strong", item.kind === "bounced" ? "слияние не прошло — попытка на сильной модели" : "проверка вернула задачу до предела — попытка на сильной модели", { model });
}

function stalled(db: DatabaseSync, item: AttentionItem, task: Task, events: TaskEvent[], engines: DecideEngines): DecideResult {
  const texts = events.map((e) => e.text);
  const looksDone = texts.findLastIndex((t) => LOOKS_DONE_RE.test(t));
  const impossible = texts.findLastIndex((t) => t.startsWith(RETRY_IMPOSSIBLE));
  const engine = item.engine ?? task.engine ?? "claude";
  const model = item.model ?? task.model ?? null;
  if (looksDone >= 0 && impossible < looksDone) {
    const { links } = fallbackLinks(db, item.project_id, engines, engine);
    const i = linkIndex(links, engine, model);
    const next = i >= 0 ? links[i + 1] : links.find((l) => l.engine !== engine);
    if (!next) return leave("работа выглядит сделанной, но следующего звена в запасной цепочке нет");
    return act(item, "retry_fallback", "работа выглядит сделанной — следующее звено доделает и закроет", {
      engine: next.engine,
      ...(next.model ? { model: next.model } : {}),
    });
  }
  if (impossible >= 0 && engine !== "claude") return act(item, "switch_to_claude", `повтор невозможен на ${engine} — переход на claude`);
  if (impossible >= 0) return leave("повтор невозможен и задача уже на claude");
  return leave("нет оценки, что работа сделана");
}

/** Проверка прошла: последнее событие проверки (check_failed / done) — не check_failed. */
function checkPassed(events: TaskEvent[]): boolean {
  const last = events.findLast((e) => ["check_failed", "done"].includes(kindOf(e)));
  return last === undefined || kindOf(last) !== "check_failed";
}

function mergeReady(db: DatabaseSync, item: AttentionItem, task: Task, events: TaskEvent[]): DecideResult {
  const unmerged = item.kind === "unmerged";
  if (unmerged ? task.status !== "done" || isMerged(task) : task.status !== "review") return leave(`${task.id} уже в другом состоянии`);
  if (unmerged && getProject(db, item.project_id)?.merge_mode === "pr" && !task.pr_ready) return leave("PR ещё не готов");
  if (!checkPassed(events)) return leave("проверка не прошла");
  if (task.lenses_pending) return leave("линзы ещё идут");
  const blocking = (getTaskFindings(db, item.project_id, task.id) ?? []).filter(isBlocking);
  if (blocking.length > 0) return leave(`блокирующих находок линз: ${blocking.length}`);
  return unmerged ? act(item, "merge", "проверка и линзы прошли") : act(item, "approve_merge", "проверка и линзы прошли");
}

/** Что автопилот сделает с пунктом «Ждёт меня». Ничего не пишет в базу. */
export function decide(db: DatabaseSync, item: AttentionItem, settings: AutopilotSettings, engines: DecideEngines): DecideResult {
  if (NEVER.has(item.kind)) return leave("этот вид всегда решает владелец");
  if (NOTIFY_ONLY.has(item.kind)) return leave("об этом автопилот только сообщает");
  switch (item.kind) {
    case "question": {
      if (settings.judge_questions === false) return judgeQuestion(db, item, settings, engines);
      if (!item.task_id) return leave("в пункте нет задачи");
      const task = getTask(db, item.project_id, item.task_id);
      if (!task) return leave(`${item.task_id} не найдена`);
      if (task.status !== "hold") return leave(`${task.id} уже не на паузе`);
      const events = getTaskDetail(db, item.project_id, item.task_id)?.events ?? [];
      return holdRoute(db, item, task, events, engines, judgeQuestion(db, item, settings, engines));
    }
    case "kb_question":
      return kbQuestion(db, item);
    case "plan_ready":
      return planReady(db, item, settings);
    case "bounced":
    case "hold":
    case "stalled":
    case "check_failed":
    case "unmerged":
    case "review_waiting":
      break;
    default:
      return leave("этот вид автопилот не разбирает");
  }
  if (!item.task_id) return leave("в пункте нет задачи");
  const task = getTask(db, item.project_id, item.task_id);
  if (!task) return leave(`${item.task_id} не найдена`);
  const events = getTaskDetail(db, item.project_id, item.task_id)?.events ?? [];
  switch (item.kind) {
    case "bounced":
      if (task.status !== "new" || task.owner) return leave(`${task.id} уже не ждёт после неудачного слияния`);
      return lensesStuck(db, item, task);
    case "hold":
      if (task.status !== "hold") return leave(`${task.id} уже не на паузе`);
      if (reviewMaxHold(events)) return lensesStuck(db, item, task);
      if (settings.judge_questions === false) return leave("пауза не после предела возвратов — решает владелец");
      return holdRoute(db, item, task, events, engines, leave("пауза не после предела возвратов — решает владелец"));
    case "stalled": {
      if (task.status !== "hold") return leave(`${task.id} уже не на паузе`);
      const prev = stalled(db, item, task, events, engines);
      if ("decision" in prev || settings.judge_questions === false) return prev;
      return holdRoute(db, item, task, events, engines, prev);
    }
    case "check_failed":
      if (settings.judge_questions === false) return leave("этот вид автопилот не разбирает");
      if (task.status !== "work") return leave(`${task.id} уже не в work`);
      return holdRoute(db, item, task, events, engines, leave("этот вид автопилот не разбирает"));
    default:
      return mergeReady(db, item, task, events);
  }
}
