import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";
import { MemberKindSchema, MemberRoleSchema, TopicKindSchema, TopicStatusSchema } from "./room.ts";

// Метрики чата команды (docs/TEAM-CHAT.md, этап 5 «Отчёты»; SPR-47-SERVER-ROOM_METRICS):
// GET /api/projects/:pid/room/metrics?from=&to= и выгрузка …/room/metrics.csv.
// Время — секунды календарного времени (рабочих часов у комнаты пока нет). Цена (доллары) видна только владельцу:
// участнику проекта поля цены приходят null.

/** Граница периода в запросе: день YYYY-MM-DD (to — включительно, до конца дня) или YYYY-MM-DD HH:MM:SS. */
export const RoomMetricsBoundSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?$/, "нужно YYYY-MM-DD или YYYY-MM-DD HH:MM:SS");

/** Самый длинный период, дней. */
export const ROOM_METRICS_MAX_DAYS = 366;
/** Период по умолчанию — последние 7 дней. */
export const ROOM_METRICS_DEFAULT_DAYS = 7;
/** Сколько тем в списке «сейчас дольше всего ждут» и «самые дорогие». */
export const ROOM_METRICS_TOP = 10;

export const RoomMetricsQuerySchema = z.object({
  from: RoomMetricsBoundSchema.optional(),
  to: RoomMetricsBoundSchema.optional(),
});
export type RoomMetricsQuery = z.infer<typeof RoomMetricsQuerySchema>;

const Count = z.number().int().nonnegative();
const Seconds = z.number().nonnegative();
/** Доля 0..1; null — не из чего считать. */
const Share = z.number().min(0).max(1).nullable();
/** Доллары; null — скрыто (не владелец). */
const Money = z.number().nonnegative().nullable();

/** Длительности: сколько случаев, медиана, 90-й процентиль и среднее, с. Нет случаев — null. */
export const DurationStatsSchema = z.object({
  count: Count,
  median_s: Seconds.nullable(),
  p90_s: Seconds.nullable(),
  mean_s: Seconds.nullable(),
});
export type DurationStats = z.infer<typeof DurationStatsSchema>;

/** Было (прошлый период той же длины) и стало (выбранный период). */
export const CompareSchema = z.object({ was: z.number().nullable(), now: z.number().nullable() });
export type Compare = z.infer<typeof CompareSchema>;

export const RoomMetricsPeriodSchema = z.object({
  from: DateTimeSecSchema,
  /** Не включительно. */
  to: DateTimeSecSchema,
  prev_from: DateTimeSecSchema,
  prev_to: DateTimeSecSchema,
  /** Момент расчёта: открытые темы ждут до него. */
  now: DateTimeSecSchema,
  /** Длительности в рабочих часах комнаты (true); false — календарное время (ответы до SPR-50). */
  working_hours: z.boolean(),
  /** Рабочие часы комнаты, по которым считали (как у напоминаний): часы [start, end), дни ISO цифрами (1 — пн … 7 — вс). */
  work_hours: z
    .object({
      start: z.number().int().min(0).max(23),
      end: z.number().int().min(1).max(24),
      days: z.string().regex(/^[1-7]{1,7}$/),
    })
    .optional(),
});
export type RoomMetricsPeriod = z.infer<typeof RoomMetricsPeriodSchema>;

/** Главные числа для строки «за неделю: 14 обращений, среднее 6 ч, 2 возврата, $3.10» — с прошлым периодом. */
export const RoomMetricsHeadlineSchema = z.object({
  cases_opened: CompareSchema,
  cases_closed: CompareSchema,
  /** Сигнал → закрыто, среднее и медиана по закрытым в периоде, с. */
  close_mean_s: CompareSchema,
  close_median_s: CompareSchema,
  returns: CompareSchema,
  escalations: CompareSchema,
  discussions_opened: CompareSchema,
  discussions_accepted: CompareSchema,
  /** Расход периода, $; null — не владелец. */
  cost: CompareSchema.nullable(),
});
export type RoomMetricsHeadline = z.infer<typeof RoomMetricsHeadlineSchema>;

export const StatusCountSchema = z.object({ status: TopicStatusSchema, count: Count });
export const SeverityCountSchema = z.object({ severity: z.string().nullable(), count: Count });

export const CaseMetricsSchema = z.object({
  /** Открыто (сигналов) в периоде. */
  opened: Count,
  /** Закрыто в периоде и как: исправлено (✓ на перепроверке), дубликат, не баг. */
  closed: Count,
  closed_by: z.object({ fixed: Count, duplicate: Count, not_a_bug: Count }),
  /** Сейчас открыто — по статусам и по severity. */
  open_now: z.object({ total: Count, by_status: z.array(StatusCountSchema), by_severity: z.array(SeverityCountSchema) }),
  /** Сигнал → разбор / задача / перепроверка / закрыто: по обращениям, дошедшим до шага в периоде. */
  to_triage: DurationStatsSchema,
  to_task: DurationStatsSchema,
  to_retest: DurationStatsSchema,
  to_closed: DurationStatsSchema,
  /** Обращения, живые в периоде (открыты до конца периода и не закрыты до его начала) — знаменатель долей. */
  active: Count,
  /** С ✗ на перепроверке в периоде и их доля среди активных. */
  returns: Count,
  returns_share: Share,
  escalated: Count,
  escalated_share: Share,
  /** Открыто заново после закрытия (новые обращения с reopened_from) в периоде. */
  reopened: Count,
});
export type CaseMetrics = z.infer<typeof CaseMetricsSchema>;

export const WaitingForKindSchema = z.enum(["role", "person", "agent"]);
export type WaitingForKind = z.infer<typeof WaitingForKindSchema>;

/** От кого ждут: роль, человек (ключ участника) или агент. */
export const WaitingForSchema = z.object({ kind: WaitingForKindSchema, key: z.string(), name: z.string() });
export type WaitingFor = z.infer<typeof WaitingForSchema>;

export const StatusTimeSchema = z.object({
  kind: TopicKindSchema,
  status: TopicStatusSchema,
  /** Сколько тем побывало в статусе в периоде. */
  topics: Count,
  total_s: Seconds,
  median_s: Seconds.nullable(),
});
export type StatusTime = z.infer<typeof StatusTimeSchema>;

export const WaitingTopicSchema = z.object({
  topic_id: z.number().int().positive(),
  num: z.number().int().positive(),
  code: z.string(),
  kind: TopicKindSchema,
  title: z.string(),
  status: TopicStatusSchema,
  since: DateTimeSecSchema,
  waiting_s: Seconds,
  waiting_for: WaitingForSchema,
});
export type WaitingTopic = z.infer<typeof WaitingTopicSchema>;

export const StuckMetricsSchema = z.object({
  /** Время по статусам внутри периода (закрывающие статусы не считаются). */
  by_status: z.array(StatusTimeSchema),
  /** Сейчас дольше всего ждут — до ROOM_METRICS_TOP тем. */
  waiting: z.array(WaitingTopicSchema),
});
export type StuckMetrics = z.infer<typeof StuckMetricsSchema>;

export const DiscussionParticipantSchema = z.object({
  key: z.string(),
  name: z.string(),
  kind: MemberKindSchema,
  messages: Count,
  proposals: Count,
  votes: Count,
});
export type DiscussionParticipant = z.infer<typeof DiscussionParticipantSchema>;

export const DiscussionMetricsSchema = z.object({
  opened: Count,
  accepted: Count,
  /** Отложено (dropped). */
  dropped: Count,
  /** Открыто → вывод (первый переход в conclusion в периоде). */
  to_conclusion: DurationStatsSchema,
  /** Предложений на обсуждение, открытое в периоде; нет обсуждений — null. */
  proposals_per_topic: z.number().nonnegative().nullable(),
  /** Доля выводов периода, отправленных «Доработать» (conclusion → ideas). */
  rework_share: Share,
  /** Участие людей и агентов в обсуждениях периода. */
  participants: z.array(DiscussionParticipantSchema),
  /** Сводно: люди и агенты. */
  by_kind: z.array(z.object({ kind: MemberKindSchema, messages: Count, proposals: Count, votes: Count })),
});
export type DiscussionMetrics = z.infer<typeof DiscussionMetricsSchema>;

export const TopicCostSchema = z.object({
  topic_id: z.number().int().positive(),
  code: z.string(),
  kind: TopicKindSchema,
  title: z.string(),
  /** Расход темы в периоде, $: ходы агентов в чате + запуски задач темы. */
  cost: z.number().nonnegative(),
});
export type TopicCost = z.infer<typeof TopicCostSchema>;

/** Расход (сумма usage.cost_usd, как на других страницах): только владельцу, участнику — null. */
export const CostMetricsSchema = z.object({
  /** За период (по началу запуска). */
  total: z.number().nonnegative(),
  chat: z.number().nonnegative(),
  tasks: z.number().nonnegative(),
  by_kind: z.array(z.object({ kind: TopicKindSchema, cost: z.number().nonnegative() })),
  /** Самые дорогие темы периода (по расходу в периоде). */
  top: z.array(TopicCostSchema),
});
export type CostMetrics = z.infer<typeof CostMetricsSchema>;

export const PersonMetricsSchema = z.object({
  key: z.string(),
  name: z.string(),
  kind: MemberKindSchema,
  roles: z.array(MemberRoleSchema),
  signals: Count,
  triages: Count,
  retests_ok: Count,
  retests_fail: Count,
  /** Ответ на зов @роль в теме: от сообщения с упоминанием до первого сообщения участника с этой ролью. */
  reaction: DurationStatsSchema,
  human_tasks_closed: Count,
  /** Расход агента за период, $; у людей 0; не владельцу — null. */
  cost: Money,
});
export type PersonMetrics = z.infer<typeof PersonMetricsSchema>;

/** GET /api/projects/:pid/room/metrics. */
export const RoomMetricsSchema = z.object({
  period: RoomMetricsPeriodSchema,
  headline: RoomMetricsHeadlineSchema,
  cases: CaseMetricsSchema,
  stuck: StuckMetricsSchema,
  discussions: DiscussionMetricsSchema,
  cost: CostMetricsSchema.nullable(),
  people: z.array(PersonMetricsSchema),
});
export type RoomMetrics = z.infer<typeof RoomMetricsSchema>;

/** Колонки CSV-выгрузки тем периода (…/room/metrics.csv), по порядку. */
export const ROOM_METRICS_CSV_COLUMNS = [
  "code",
  "kind",
  "title",
  "status",
  "author",
  "opened",
  "closed",
  "status_times",
  "attempts",
  "cost",
] as const;

/** Поле CSV: в кавычках, если есть запятая, кавычка или перевод строки; кавычки удваиваются. */
export function csvField(v: string | number | null | undefined): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/** Строка CSV с переводом строки CRLF (RFC 4180). */
export function csvRow(fields: readonly (string | number | null | undefined)[]): string {
  return `${fields.map(csvField).join(",")}\r\n`;
}
