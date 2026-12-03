import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";
import { PrioritySchema, TaskIdSchema, TaskStatusSchema } from "./task.ts";

// Автоматизации «когда → то»: четыре вида правил, без общего языка правил.
//   task.status   → start_role   (задача перешла в статус X — запустить исполнителя роли Y на неё)
//   task.merged   → ready_task   (задача A влита — черновик B в new)
//   task.returned → lead_split   (задача вернулась N-й раз — техлид предлагает разрезать или дописать контекст)
//   cron          → create_task  (по расписанию — задача по шаблону)

// ---------- cron: 5 полей, свой простой разбор ----------

/** Разобранное выражение: разрешённые значения каждого поля (по возрастанию); `*` поля дня — флаг any. */
export interface Cron {
  minute: number[];
  hour: number[];
  day: number[];
  month: number[];
  weekday: number[];
  /** Поле «день месяца» — `*` (без ограничения). */
  anyDay: boolean;
  /** Поле «день недели» — `*`. */
  anyWeekday: boolean;
}

const CRON_FIELDS = [
  { name: "минуты", min: 0, max: 59 },
  { name: "часы", min: 0, max: 23 },
  { name: "день месяца", min: 1, max: 31 },
  { name: "месяц", min: 1, max: 12 },
  { name: "день недели", min: 0, max: 7 },
] as const;

function parseField(raw: string, f: (typeof CRON_FIELDS)[number]): number[] | string {
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    if (part === "*") {
      for (let v = f.min; v <= f.max; v++) out.add(v);
      continue;
    }
    const step = /^\*\/(\d+)$/.exec(part);
    if (step) {
      const n = Number(step[1]);
      if (n < 1 || n > f.max) return `${f.name}: шаг «${part}» вне 1…${f.max}`;
      for (let v = f.min; v <= f.max; v += n) out.add(v);
      continue;
    }
    if (!/^\d+$/.test(part)) return `${f.name}: «${part}» — нужно число, *, */n или список через запятую`;
    const v = Number(part);
    if (v < f.min || v > f.max) return `${f.name}: ${v} вне ${f.min}…${f.max}`;
    out.add(v);
  }
  return [...out].sort((a, b) => a - b);
}

/** Разбор выражения из 5 полей (минуты, часы, день, месяц, день недели): `*`, числа, списки, `*\/n`. День недели 7 = 0 (воскресенье). */
export function parseCron(expr: string): { ok: true; cron: Cron } | { ok: false; error: string } {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5 || parts[0] === "") return { ok: false, error: `нужно 5 полей через пробел, а их ${parts[0] === "" ? 0 : parts.length}` };
  const fields: number[][] = [];
  for (let i = 0; i < 5; i++) {
    const r = parseField(parts[i]!, CRON_FIELDS[i]!);
    if (typeof r === "string") return { ok: false, error: r };
    fields.push(r);
  }
  const weekday = [...new Set(fields[4]!.map((d) => (d === 7 ? 0 : d)))].sort((a, b) => a - b);
  return {
    ok: true,
    cron: {
      minute: fields[0]!,
      hour: fields[1]!,
      day: fields[2]!,
      month: fields[3]!,
      weekday,
      anyDay: parts[2] === "*",
      anyWeekday: parts[4] === "*",
    },
  };
}

/**
 * Подходит ли минута (местное время). День — как в cron: заданы оба поля дня — достаточно любого,
 * задано одно — только оно.
 */
export function cronMatches(cron: Cron, d: Date): boolean {
  if (!cron.minute.includes(d.getMinutes()) || !cron.hour.includes(d.getHours()) || !cron.month.includes(d.getMonth() + 1)) {
    return false;
  }
  const day = cron.day.includes(d.getDate());
  const weekday = cron.weekday.includes(d.getDay());
  if (cron.anyDay && cron.anyWeekday) return true;
  if (cron.anyDay) return weekday;
  if (cron.anyWeekday) return day;
  return day || weekday;
}

const CronExprSchema = z.string().superRefine((v, ctx) => {
  const r = parseCron(v);
  if (!r.ok) ctx.addIssue({ code: "custom", message: `cron: ${r.error}` });
});

// ---------- правила ----------

/** Роль исполнителя, которого запускает start_role: worker берёт задачу в new, reviewer — на проверке. */
export const AutomationRoleSchema = z.enum(["worker", "reviewer"]);
export type AutomationRole = z.infer<typeof AutomationRoleSchema>;

const AreaSchema = z.string().regex(/^[A-Z]+$/);

export const AutomationWhenSchema = z.discriminatedUnion("kind", [
  /** Задача перешла в статус; area — только задачи этой области. */
  z.object({ kind: z.literal("task.status"), status: TaskStatusSchema, area: AreaSchema.optional() }),
  /** Задача task_id влита. */
  z.object({ kind: z.literal("task.merged"), task_id: TaskIdSchema }),
  /** Задача вернулась times-й раз (возврат с проверки или владельцем); area — фильтр области. */
  z.object({ kind: z.literal("task.returned"), times: z.number().int().min(1).max(100).default(2), area: AreaSchema.optional() }),
  /** Расписание: 5 полей. */
  z.object({ kind: z.literal("cron"), expr: CronExprSchema }),
]);
export type AutomationWhen = z.infer<typeof AutomationWhenSchema>;

export const AutomationThenSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("start_role"), role: AutomationRoleSchema }),
  /** Черновик task_id — в new. */
  z.object({ kind: z.literal("ready_task"), task_id: TaskIdSchema }),
  /** Техлид предлагает разрезать задачу или дописать контекст: план на утверждение, как быстрая задача. note — добавка к заданию. */
  z.object({ kind: z.literal("lead_split"), note: z.string().max(2_000).optional() }),
  /**
   * Задача по шаблону. ID: SPR-<текущий спринт>-<area>-<name>_<ГГГГММДДЧЧММ>.
   * draft — завести черновиком; по умолчанию да: правило по расписанию не запускает работу без владельца,
   * сразу в new — только явным draft: false.
   */
  z.object({
    kind: z.literal("create_task"),
    title: z.string().trim().min(1).max(300),
    body: z.string().max(20_000).optional(),
    scope: z.array(z.string()).optional(),
    area: AreaSchema.default("ALL"),
    name: z.string().regex(/^[A-Z0-9_]+$/).default("CRON"),
    priority: PrioritySchema.default("P2"),
    draft: z.boolean().default(true),
  }),
]);
export type AutomationThen = z.infer<typeof AutomationThenSchema>;

export type AutomationWhenKind = AutomationWhen["kind"];
export type AutomationThenKind = AutomationThen["kind"];

/** Единственные допустимые пары «когда → то». */
export const AUTOMATION_PAIRS: Record<AutomationWhenKind, AutomationThenKind> = {
  "task.status": "start_role",
  "task.merged": "ready_task",
  "task.returned": "lead_split",
  cron: "create_task",
};

/** Ошибка пары или null. */
export function automationPairError(when: AutomationWhenKind, then: AutomationThenKind): string | null {
  const want = AUTOMATION_PAIRS[when];
  return want === then ? null : `для «${when}» действие только «${want}», а не «${then}»`;
}

/** Не чаще раза в столько минут одно правило на одну задачу. */
export const AUTOMATION_TASK_COOLDOWN_MIN = 5;
/** Столько срабатываний за час — правило выключается (похоже на петлю). */
export const AUTOMATION_HOURLY_MAX = 20;

export const AutomationSchema = z.object({
  id: z.number().int(),
  project_id: z.number().int(),
  when: AutomationWhenSchema,
  then: AutomationThenSchema,
  enabled: z.boolean(),
  /** Последнее срабатывание; null — не срабатывало. */
  last_run: DateTimeSecSchema.nullable(),
  /** Сколько раз сработало. */
  runs: z.number().int().nonnegative(),
  /** Итог последнего срабатывания или пропуска (для cron — «пропущено: …»). */
  last_result: z.string(),
  /** Почему выключено сервисом (петля); пусто — не выключалось или включено снова. */
  disabled_reason: z.string(),
  created: DateTimeSecSchema,
  updated: DateTimeSecSchema,
});
export type Automation = z.infer<typeof AutomationSchema>;

export const CreateAutomationSchema = z
  .object({ when: AutomationWhenSchema, then: AutomationThenSchema, enabled: z.boolean().optional() })
  .superRefine((v, ctx) => {
    const err = automationPairError(v.when.kind, v.then.kind);
    if (err) ctx.addIssue({ code: "custom", path: ["then"], message: err });
  });
export type CreateAutomation = z.infer<typeof CreateAutomationSchema>;

/** Правка: пара проверяется по итоговому правилу на сервере. enabled: true снимает disabled_reason. */
export const UpdateAutomationSchema = z.object({
  when: AutomationWhenSchema.optional(),
  then: AutomationThenSchema.optional(),
  enabled: z.boolean().optional(),
});
export type UpdateAutomation = z.infer<typeof UpdateAutomationSchema>;

/** Кто пишет в журнал задачи. */
export const automationWho = (id: number): string => `automation:${id}`;
