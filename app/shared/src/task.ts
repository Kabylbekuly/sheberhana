import { z } from "zod";

export const TaskStatusSchema = z.enum(["draft", "new", "work", "review", "hold", "done", "old"]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const PrioritySchema = z.enum(["P0", "P1", "P2", "P3"]);
export type Priority = z.infer<typeof PrioritySchema>;

export const TaskIdSchema = z.string().regex(/^SPR-\d+-[A-Z]+-[A-Z0-9_]+$/);

export const DateTimeSchema = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

/** Сложность задачи: нет поля — «обычная». */
export const ComplexitySchema = z.enum(["easy", "normal", "hard"]);
export type Complexity = z.infer<typeof ComplexitySchema>;

/** Линзы «охотников за багами»: узкие проверяющие только на чтение перед проверкой или слиянием сложной задачи. */
export const LensKeySchema = z.enum(["security", "errors", "tests", "editor"]);
export type LensKey = z.infer<typeof LensKeySchema>;
export const DEFAULT_REVIEW_LENSES: LensKey[] = ["security", "errors", "tests"];
/** С какой сложности задачи линзы включаются по умолчанию. */
export const DEFAULT_REVIEW_LENSES_FROM: Complexity = "hard";

/** Важность находки: выше minor — задача возвращается исполнителю. */
export const FindingSeveritySchema = z.enum(["minor", "major", "critical"]);
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;

/** Находка линзы — привязана к строке новой версии файла в диффе задачи. */
export const LensFindingSchema = z.object({
  lens: LensKeySchema,
  path: z.string().min(1),
  line: z.number().int().min(1),
  severity: FindingSeveritySchema,
  text: z.string().min(1),
});
export type LensFinding = z.infer<typeof LensFindingSchema>;

/**
 * Кто делает задачу (SPR-46): ai — исполнитель-агент в своей ветке; human — человек: без ветки, проверки, линз
 * и слияния, закрывается с сайта. У задачи нет поля — ai.
 */
export const TaskKindSchema = z.enum(["ai", "human"]);
export type TaskKind = z.infer<typeof TaskKindSchema>;

export const TaskSchema = z.object({
  id: TaskIdSchema,
  project_id: z.number().int(),
  title: z.string(),
  sprint: z.number().int(),
  area: z.string(),
  priority: PrioritySchema,
  status: TaskStatusSchema,
  branch: z.string(),
  scope: z.array(z.string()),
  depends_on: z.array(z.string()),
  check: z.string(),
  cost: z.number(),
  tokens: z.number().int(),
  returns: z.number().int().min(0),
  max_turns: z.number().int().optional(),
  engine: z.string().optional(),
  model: z.string().optional(),
  complexity: ComplexitySchema.optional(),
  /** Оценка lead: минут работы одного исполнителя; нет поля — оценки нет. */
  estimate_min: z.number().int().min(1).optional(),
  /** Факт: сумма запусков исполнителя, минут (округление); у незакрытой задачи нет. */
  actual_min: z.number().int().min(0).optional(),
  /** true — сложность предложена автоматической оценкой, человек её не ставил. */
  complexity_auto: z.boolean().optional(),
  owner: z.string().optional(),
  hold_reason: z.string().optional(),
  merged: z.string().optional(),
  pr_number: z.number().int().positive().optional(),
  pr_url: z.string().url().optional(),
  pr_ready: z.boolean().optional(),
  pr_return_owner: z.string().optional(),
  reviewer: z.string().optional(),
  /** План, из которого задача создана. */
  plan_id: z.number().int().optional(),
  /** Родитель: эта задача — подзадача (не больше двух уровней). */
  parent_id: TaskIdSchema.optional(),
  /** У родителя: сколько подзадач и сколько из них закрыто; архивные не считаются. */
  children: z.object({ total: z.number().int(), done: z.number().int() }).optional(),
  /**
   * Карточка не заполнена — исполнитель её не берёт: причина вида «пустой scope; …», null — заполнена.
   * Сервис отдаёт всегда; нет поля (старые клиенты, задачи не из базы) — считается заполненной.
   */
  incomplete: z.string().nullable().optional(),
  /**
   * Закрыта исполнителем, идут линзы: задача в review или done, но проверяющий её не берёт и очередь слияния
   * не вливает, пока линзы не закончат. Нет поля — линзы не идут.
   */
  lenses_pending: z.boolean().optional(),
  /** Задача для человека — `human`; нет поля — для исполнителя-агента (ai). */
  kind: TaskKindSchema.optional(),
  /** Кому из людей назначена (users.id); нет поля — никому. */
  assignee_user_id: z.number().int().positive().optional(),
  /** Кто из людей закрыл задачу для человека (users.id). */
  closed_by: z.number().int().positive().optional(),
  /**
   * Галочки строгости (по умолчанию задача на доверии: агент в песочнице запускает любые команды, done требует только
   * коммит и чистое дерево, линз и предела возвратов нет, детектор зацикливания только пишет событие, слияние без тестов).
   * strict_tests — проверка check при done и тесты в очереди слияния; strict_security — линза security и строгий профиль
   * песочницы; verify_agent — проверка другим агентом. Сервис отдаёт всегда; нет поля — false.
   */
  strict_tests: z.boolean().optional(),
  strict_security: z.boolean().optional(),
  verify_agent: z.boolean().optional(),
  created: DateTimeSchema,
  updated: DateTimeSchema,
});

export type Task = z.infer<typeof TaskSchema>;

/** Галочки строгости задачи. */
export type StrictFlags = Pick<Task, "strict_tests" | "strict_security" | "verify_agent">;

/** Задача на доверии: ни одной галочки строгости — без проверок на пути (линз, предела возвратов, паузы детектора). */
export function isTrusted(t: StrictFlags): boolean {
  return t.strict_tests !== true && t.strict_security !== true && t.verify_agent !== true;
}

/** «Проверка другим агентом» ставится сама при сложности hard (снять можно). */
export function defaultVerifyAgent(complexity: Task["complexity"]): boolean {
  return complexity === "hard";
}

/** Scope пуст или «-»: файлы задачи не указаны. */
export function isFreeScope(scope: string[]): boolean {
  return scope.length === 0 || (scope.length === 1 && scope[0]!.trim() === "-");
}

/** Начало причины отказа взять незаполненную карточку. */
export const CARD_INCOMPLETE_PREFIX = "карточка не заполнена";

/** Текст раздела «## name» без комментариев; null — раздела нет. */
function section(body: string, name: string): string | null {
  const lines = body.replace(/<!--[\s\S]*?-->/g, "").split("\n");
  const start = lines.findIndex((l) => l.trim() === `## ${name}`);
  if (start < 0) return null;
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^##\s/.test(l)) break;
    out.push(l);
  }
  return out.join("\n");
}

/**
 * Почему карточка не заполнена; null — заполнена. Пустой scope; в «Цель» нет текста кроме комментария шаблона;
 * в «Что сделать» нет ни одного непустого пункта. Раздела нет вовсе — его не проверяем (тело свободной формы).
 */
export function cardIncomplete(scope: string[], body: string): string | null {
  return cardIncompleteFrom(scope, cardBodyGaps(body));
}

/**
 * Часть cardIncomplete по телу: пробелы «Цели» и «Что сделать» через «; »; всё заполнено — "". Сервис хранит её
 * в задаче (tasks.card_gaps) и не читает тела всех задач ради списка.
 */
export function cardBodyGaps(body: string): string {
  const why: string[] = [];
  const goal = section(body, "Цель");
  if (goal !== null && goal.trim() === "") why.push("в «Цель» только комментарий шаблона");
  const todo = section(body, "Что сделать");
  if (todo !== null && todo.replace(/^\s*[-*]\s+\[[ xX]\]\s*$/gm, "").trim() === "") why.push("пустой «Что сделать»");
  return why.join("; ");
}

/** cardIncomplete по scope и готовой части по телу (cardBodyGaps). */
export function cardIncompleteFrom(scope: string[], bodyGaps: string): string | null {
  const why = [...(isFreeScope(scope) ? ["пустой scope"] : []), ...(bodyGaps === "" ? [] : [bodyGaps])];
  return why.length === 0 ? null : why.join("; ");
}

export const TaskEventKindSchema = z.enum([
  "created",
  "ready",
  "take",
  /** Возврат задачи в new. */
  "release",
  "note",
  /** Запись расхода запуска. */
  "usage",
  /** Пауза агентом (вопрос/причина модели). */
  "hold",
  /** Пауза владельцем или lead с сайта. */
  "hold_owner",
  /** Техническая пауза сервиса. */
  "hold_auto",
  "resume",
  /** Закрытие отклонено проверкой. */
  "check_failed",
  "done",
  "to_review",
  "review_take",
  /** Снят проверяющий. */
  "review_release",
  "approve",
  "reject",
  "merged",
  /** Возврат при слиянии. */
  "bounced",
  /** Закрыта без выполнения (дубль, не нужна) — ушла в архив. */
  "archived",
  /** Возврат владельцем при приёмке. */
  "owner_return",
  /** Импорт из kit. */
  "import",
]);
export type TaskEventKind = z.infer<typeof TaskEventKindSchema>;

export const TaskEventSchema = z.object({
  id: z.number().int(),
  task_id: TaskIdSchema,
  time: DateTimeSchema,
  who: z.string(),
  /** Имя человека для подписи `user:<id>` (SPR-46); у других подписей нет. */
  who_name: z.string().optional(),
  text: z.string(),
  kind: TaskEventKindSchema.optional(),
});
export type TaskEvent = z.infer<typeof TaskEventSchema>;

const SwarmTimeSchema = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

/** Метрики роя у главной задачи: «по часам» и «работы агентов». */
export const SwarmStatsSchema = z.object({
  plan_id: z.number().int(),
  /** Сколько исполнителей одновременно просил владелец. */
  parallel: z.number().int().min(1),
  /** Утверждение плана — начало роя. */
  started: SwarmTimeSchema,
  /** Последнее слияние подзадачи; null — рой ещё идёт. */
  finished: SwarmTimeSchema.nullable(),
  /** По часам, с: от утверждения до последнего слияния (идёт — до сейчас). */
  wall_seconds: z.number().int().min(0),
  /** Работы агентов, с: сумма длительностей запусков по подзадачам. */
  agent_seconds: z.number().int().min(0),
  /** Число запусков по подзадачам. */
  runs: z.number().int().min(0),
  subtasks_total: z.number().int().min(0),
  subtasks_merged: z.number().int().min(0),
});
export type SwarmStats = z.infer<typeof SwarmStatsSchema>;

export const TaskDetailSchema = TaskSchema.extend({
  body: z.string(),
  events: z.array(TaskEventSchema),
  /** Только у главной задачи роя. */
  swarm: SwarmStatsSchema.optional(),
  /** Находки линз последнего раунда (для показа в диффе); нет поля — линзы задачу не смотрели. */
  findings: z.array(LensFindingSchema).optional(),
});
export type TaskDetail = z.infer<typeof TaskDetailSchema>;

/** Задача для человека: исполнители её не берут, ветки, проверки, линз и слияния у неё нет. */
export function isHumanTask(t: { kind?: TaskKind | undefined }): boolean {
  return t.kind === "human";
}

/** «Готово» по задаче для человека: комментарий обязателен. */
export const DoneHumanSchema = z.object({ comment: z.string().trim().min(1).max(4000) });
export type DoneHuman = z.infer<typeof DoneHumanSchema>;

/** Назначить задачу человеку (она становится задачей для человека); null — снять назначение. */
export const AssignTaskSchema = z.object({ user_id: z.number().int().positive().nullable() });
export type AssignTask = z.infer<typeof AssignTaskSchema>;
