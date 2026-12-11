import { z } from "zod";
import { AgentRoleSchema } from "./agent.ts";
import { RunnerSchema } from "./events.ts";
import { TaskCountsSchema } from "./project-setup.ts";
import { IdeaLinksSchema, IdeaWaitingKindSchema } from "./idea.ts";
import { DateTimeSecSchema } from "./run.ts";
import { TaskEventKindSchema } from "./task.ts";

const Count = z.number().int().min(0);

/** Состояние проекта на панели. */
export const ProjectStateSchema = z.enum(["working", "waiting", "idle", "error"]);
export type ProjectState = z.infer<typeof ProjectStateSchema>;

export const UsageAmountSchema = z.object({
  cost_usd: z.number().min(0),
  tokens: Count,
});
export type UsageAmount = z.infer<typeof UsageAmountSchema>;

export const DashboardAgentSchema = RunnerSchema.pick({
  project_id: true,
  name: true,
  task_id: true,
  idle: true,
  agent_id: true,
  role: true,
}).extend({ since: DateTimeSecSchema });
export type DashboardAgent = z.infer<typeof DashboardAgentSchema>;

/** Вид пункта ленты: события журнала задач плюс события запусков. */
export const FeedKindSchema = z.enum([...TaskEventKindSchema.options, "run_started", "run_finished", "budget_stop"]);
export type FeedKind = z.infer<typeof FeedKindSchema>;

export const LastEventSchema = z.object({
  time: DateTimeSecSchema,
  kind: FeedKindSchema,
  who: z.string(),
  text: z.string(),
  task_id: z.string().nullable(),
});
export type LastEvent = z.infer<typeof LastEventSchema>;

export const DashboardProjectSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  path: z.string(),
  state: ProjectStateSchema,
  path_exists: z.boolean(),
  counts: TaskCountsSchema,
  agents: z.array(DashboardAgentSchema),
  /** Сколько пунктов «ждёт меня». */
  waiting: Count,
  usage_today: UsageAmountSchema,
  usage_total: UsageAmountSchema,
  last_event: LastEventSchema.nullable(),
});
export type DashboardProject = z.infer<typeof DashboardProjectSchema>;

/** Почему проект стоит: причина, по которой ни одна новая задача не может стартовать. */
export const StallReasonSchema = z.enum(["question", "depends", "limit", "scope"]);
export type StallReason = z.infer<typeof StallReasonSchema>;

export const StallSchema = z.object({
  project_id: z.number().int(),
  project_name: z.string(),
  /** Сколько задач в new ждут. */
  waiting: Count,
  reason: StallReasonSchema,
  /** question: задача на паузе, которую ждут. */
  task_id: z.string().optional(),
  text: z.string(),
});
export type Stall = z.infer<typeof StallSchema>;

export const DashboardSchema = z.object({
  projects: z.array(DashboardProjectSchema),
  /** Проекты без живых исполнителей, где новые задачи есть, но ни одна не может стартовать. */
  stalls: z.array(StallSchema).optional(),
  /** Сколько идей всех проектов ждут владельца (число на пункте меню «Идеи»). */
  ideas_waiting: Count.optional(),
  totals: z.object({
    projects: Count,
    working: Count,
    waiting: Count,
    idle: Count,
    error: Count,
    agents: Count,
    usage_today: UsageAmountSchema,
  }),
});
export type Dashboard = z.infer<typeof DashboardSchema>;

export const FeedRunSchema = z.object({
  id: z.number().int(),
  role: AgentRoleSchema,
  engine: z.string(),
  model: z.string().optional(),
  status: z.string().optional(),
  seconds: Count.optional(),
  cost_usd: z.number().min(0).optional(),
  tokens: Count.optional(),
});
export type FeedRun = z.infer<typeof FeedRunSchema>;

export const FeedItemSchema = z.object({
  /** Уникален в ленте: "e:12", "rs:5", "rf:5", "x:3". */
  id: z.string(),
  kind: FeedKindSchema,
  time: DateTimeSecSchema,
  project_id: z.number().int(),
  project_name: z.string(),
  task_id: z.string().nullable(),
  task_title: z.string().nullable(),
  who: z.string(),
  text: z.string(),
  run: FeedRunSchema.optional(),
});
export type FeedItem = z.infer<typeof FeedItemSchema>;

export const FeedPageSchema = z.object({
  items: z.array(FeedItemSchema),
  /** Непрозрачный курсор «раньше чем»; null — дальше нет. */
  next_before: z.string().nullable(),
});
export type FeedPage = z.infer<typeof FeedPageSchema>;

const IntFromString = z.string().regex(/^\d+$/).transform(Number);

/** Разбор строки запроса ленты. */
export const FeedQuerySchema = z.object({
  project: IntFromString.optional(),
  agent: z.string().optional(),
  /** "a,b" → массив видов; неизвестный вид — ошибка. */
  kind: z
    .string()
    .transform((v) => v.split(",").map((s) => s.trim()).filter((s) => s !== ""))
    .pipe(z.array(FeedKindSchema))
    .optional(),
  limit: IntFromString.pipe(z.number().int().min(1).max(200)).default(50),
  before: z.string().optional(),
  /** "1" — без служебных видов note, resume, run_finished; "0" — как без параметра. */
  important: z
    .enum(["0", "1"])
    .transform((v) => v === "1")
    .optional(),
});
export type FeedQuery = z.infer<typeof FeedQuerySchema>;

/**
 * Подвид пункта room_waiting (чат команды): retest — перепроверить обращение, открытое владельцем;
 * draft_task — черновик задачи из обращения ждёт «В работу»; agent_proposal — агент предлагает «дубликат» / «не баг»;
 * escalated — обращение эскалировано; conclusion — вывод обсуждения ждёт «Принять»; spend_cap — агенты темы упёрлись в потолок расхода.
 */
export const RoomWaitingKindSchema = z.enum(["retest", "draft_task", "agent_proposal", "escalated", "conclusion", "spend_cap"]);
export type RoomWaitingKind = z.infer<typeof RoomWaitingKindSchema>;

/** Вид пункта «ждёт меня». Порядок перечисления = порядок важности (первый — важнее всех). */
export const AttentionKindSchema = z.enum([
  "question",
  "plan_ready",
  "kb_question",
  /** Внешний ИИ (ключ MCP в режиме ask) просит выполнить действие уровня manage; mcp_request_id — номер запроса. */
  "mcp_request",
  /** Идея ждёт владельца: вопрос чата или оркестра, итог на одобрение, команда, сбой. */
  "idea_waiting",
  /** Чат команды ждёт владельца; подвид — room_waiting (RoomWaitingKindSchema), ссылка на тему — room_link. */
  "room_waiting",
  /** Предохранитель очереди проекта: две задачи подряд упали на одном техническом сбое — новые не берутся (who = fuse). */
  "fuse",
  /** Сторож git: настройка git проекта изменилась и ждёт подтверждения (task_id null, значений конфигурации в пункте нет). */
  "git_guard",
  "bounced",
  "check_failed",
  "plan_failed",
  "hold",
  "engine_limit",
  /** Установленный CLI движка старее требуемой версии (engine — имя движка; cli_* — версии и команда обновления). */
  "cli_outdated",
  /** Запуск исполнителя давно молчит (нет вывода silent_minutes минут); who — имя исполнителя, run_id — номер запуска. */
  "run_silent",
  "budget_stop",
  /** Автоматизация выключена петлёй (слишком частые срабатывания); who = automation:<id>. */
  "automation_off",
  /** Расход дня cost_day по нашим запускам расходится с ccusage; не относится к проекту (project_id 0, project_name ""). */
  "cost_drift",
  /** Суточная копия базы не сделана или не прошла проверку; не относится к проекту (project_id 0), who = backup / backup-offsite. */
  "backup_failed",
  "unmerged",
  "review_waiting",
  /** Сбой исполнителя: техническая пауза сервиса (завершился, не закрыв задачу, и т. п.), а не вопрос. */
  "stalled",
]);
export type AttentionKind = z.infer<typeof AttentionKindSchema>;

export const AttentionItemSchema = z.object({
  kind: AttentionKindSchema,
  project_id: z.number().int(),
  project_name: z.string(),
  task_id: z.string().nullable(),
  title: z.string().nullable(),
  text: z.string(),
  time: DateTimeSecSchema,
  who: z.string().nullable(),
  plan_id: z.number().int().optional(),
  question_id: z.number().int().optional(),
  /** Пауза: вопрос одной строкой; null — в тексте паузы вопроса не нашлось. */
  question: z.string().nullable().optional(),
  /** Пауза: варианты ответа (sheber ask), номер для ответа — индекс + 1. */
  options: z.array(z.string()).optional(),
  /** Пауза: остальной текст — пояснение агента; у старых пауз — весь текст. */
  details: z.string().optional(),
  /** Пауза: сколько задач в new/draft ждут эту задачу прямо или через цепочку depends_on. */
  blocks: Count.optional(),
  /** stalled, run_silent: движок и модель (последнего) запуска по задаче; cost_drift: движок, чей расход сверялся. */
  engine: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  /** cli_outdated: установленная и требуемая версия CLI, команда обновления. */
  cli_installed: z.string().optional(),
  cli_required: z.string().optional(),
  cli_update_command: z.string().optional(),
  /** stalled: изменённых файлов в рабочей копии (git status --porcelain); null — копии нет или git не ответил. */
  changed_files: Count.nullable().optional(),
  /** idea_waiting: ключ идеи, чего она ждёт и ссылки на чат, оркестр, план. */
  idea_key: z.string().optional(),
  idea_waiting: IdeaWaitingKindSchema.optional(),
  idea_links: IdeaLinksSchema.optional(),
  /** mcp_request: номер запроса (POST /api/mcp-requests/:id/approve | reject) и инструмент. */
  mcp_request_id: z.number().int().optional(),
  mcp_tool: z.string().optional(),
  /** room_waiting: подвид, номер темы (null — общий чат) и ссылка на неё (/p/:pid/room/:num или /p/:pid/chat). */
  room_waiting: RoomWaitingKindSchema.optional(),
  topic_num: z.number().int().min(1).nullable().optional(),
  room_link: z.string().optional(),
  /** run_silent: номер запуска, время последнего вывода, сколько минут нет вывода и последний шаг (что делал). */
  run_id: z.number().int().optional(),
  last_output: DateTimeSecSchema.optional(),
  silent_minutes: Count.optional(),
  last_step: z.string().optional(),
  /** cost_drift: день (YYYY-MM-DD), расход по нашим запускам и по ccusage, расхождение в % (null — у ccusage 0). */
  cost_day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  ours_usd: z.number().min(0).optional(),
  ccusage_usd: z.number().min(0).optional(),
  diff_pct: z.number().nullable().optional(),
});
export type AttentionItem = z.infer<typeof AttentionItemSchema>;

export const AttentionListSchema = z.object({ items: z.array(AttentionItemSchema) });
export type AttentionList = z.infer<typeof AttentionListSchema>;

export const StopAllResultSchema = z.object({
  stopped: z.array(z.object({ project_id: z.number().int(), name: z.string() })),
});
export type StopAllResult = z.infer<typeof StopAllResultSchema>;

/** «Продолжить» после предохранителя очереди: какие задачи сняты с паузы. */
export const FuseResetResultSchema = z.object({ resumed: z.array(z.string()) });
export type FuseResetResult = z.infer<typeof FuseResetResultSchema>;

const DateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Счётчики событий за сутки для главной. */
export const HomeDayCountsSchema = z.object({
  created: Count,
  taken: Count,
  merged: Count,
  held: Count,
  returned: Count,
});
export type HomeDayCounts = z.infer<typeof HomeDayCountsSchema>;

/** Точка графика за 14 суток. */
export const HomeDayPointSchema = z.object({
  date: DateOnly,
  merged: Count,
  returned: Count,
  /** Среднее время от взятия до слияния, минуты; нет слитых — 0. */
  avg_minutes: z.number().min(0),
  cost_usd: z.number().min(0),
});
export type HomeDayPoint = z.infer<typeof HomeDayPointSchema>;

/** Живой исполнитель на главной. */
export const HomeLiveSchema = z.object({
  project_id: z.number().int(),
  project_name: z.string(),
  runner: z.string(),
  task_id: z.string().nullable(),
  task_title: z.string().nullable(),
  since: DateTimeSecSchema,
  /** «Бэкенд · Sonnet»; без агента с ролью — имя исполнителя и модель запуска. */
  label: z.string(),
  agent_id: z.number().int().nullable(),
  /** Вид прав. */
  role: AgentRoleSchema.nullable(),
});
export type HomeLive = z.infer<typeof HomeLiveSchema>;

export const HomeTopAgentSchema = z.object({
  key: z.string(),
  agent_id: z.number().int().nullable(),
  label: z.string(),
  owner_stars: z.number().nullable(),
  /** Доля слитых с первого раза, 0–100. */
  first_time_pct: z.number().min(0).max(100),
  merged: Count,
});
export type HomeTopAgent = z.infer<typeof HomeTopAgentSchema>;

export const HomeSchema = z.object({
  date: DateOnly,
  project_id: z.number().int().nullable(),
  today: HomeDayCountsSchema,
  /** Вчера до того же часа и минуты, что сейчас. */
  yesterday: HomeDayCountsSchema,
  /** Весь вчерашний день. */
  yesterday_full: HomeDayCountsSchema.optional(),
  /** Ровно 14 суток подряд, последние — сегодня. */
  days: z.array(HomeDayPointSchema).length(14),
  live: z.array(HomeLiveSchema),
  top_agents: z.array(HomeTopAgentSchema).max(5),
  usage_today: UsageAmountSchema,
  usage_14d: UsageAmountSchema,
});
export type Home = z.infer<typeof HomeSchema>;

/** Виды ленты, которые «важная» лента (important=1) отбрасывает: служебный шум. */
export const FEED_NOISE_KINDS: readonly FeedKind[] = ["note", "resume", "run_finished"];

/** Порог доли оценок lead «в пределах ±30%», ниже которого сводка проекта поднимает тревогу. */
export const ESTIMATES_ALERT_THRESHOLD = 0.5;

/** Сводка проекта: что ждёт меня, идёт ли работа, куда движемся, сколько стоит. */
export const ProjectSummarySchema = z.object({
  waiting: z.object({ count: Count, top3: z.array(AttentionItemSchema).max(3) }),
  /** Работающие (живые) исполнители проекта. */
  live: z.array(DashboardAgentSchema),
  /** Задачи в работе или на паузе дольше 24 часов (top3 — самые давние). */
  stuck: z.object({
    count: Count,
    top3: z
      .array(z.object({ task_id: z.string(), title: z.string(), status: z.enum(["work", "hold"]), updated: z.string() }))
      .max(3),
  }),
  /** Активный план (утверждённый, с незакрытыми задачами) или цель проекта; null — нет ни того ни другого. */
  plan: z.object({ title: z.string(), done: Count, total: Count }).nullable(),
  merged_7d: Count,
  cost_today: z.number().min(0),
  cost_7d: z.number().min(0),
  /** null — оценок мало или точность не ниже порога. */
  estimates_alert: z.object({ share_within_30: z.number().min(0).max(1), threshold: z.number() }).nullable(),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
