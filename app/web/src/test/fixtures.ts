import {
  AGENT_PRESETS,
  DEFAULT_ENGINE_LIMIT,
  DEFAULT_ROUTING,
  QUOTA_ENGINES,
  READINESS_LABEL,
  ReadinessKeySchema,
} from "@sheberhana/shared";
import type { AgentPresetView } from "../api.ts";
import type {
  Agent,
  AttentionItem,
  ComplexityEstimate,
  ComplexityUsage,
  Dashboard,
  DashboardAgent,
  DashboardProject,
  AllDayList,
  AllDayReport,
  DayList,
  DayReport,
  DirListing,
  EngineLimit,
  EngineLimits,
  EngineQuota,
  Quota,
  QuotaPeriod,
  EngineInfo,
  FeedItem,
  FeedPage,
  KbPage,
  KbProposalView,
  KbQuestion,
  KbSearchResult,
  KbTree,
  KbTreeItem,
  KbVersion,
  KitImportResult,
  Model,
  Orchestra,
  OrchestraBuild,
  OrchestraDetail,
  OrchestraListItem,
  OrchestraMessage,
  OrchestraRole,
  Plan,
  PlanApproveResult,
  PlanDetail,
  PlanListItem,
  Project,
  ProjectInspection,
  ProjectOverview,
  ProjectReadiness,
  ProjectRoutingView,
  ReadinessKey,
  RoutingSettings,
  Run,
  Runner,
  Task,
  TryCheckResult,
  UsageLimit,
} from "@sheberhana/shared";

/** Недельный лимит движка в ответе расхода: 66% использовано, 34% осталось, сброс в пятницу 17:00. */
export function usageLimit(over: Partial<UsageLimit> = {}): UsageLimit {
  return { engine: "claude", used_pct: 66, left_pct: 34, resets_at: "2026-11-27 17:00:00", source: "engine", ...over };
}

/** Образцы данных для тестов (подходят под схемы `@sheberhana/shared`). */
export function project(over: Partial<Project> = {}): Project {
  return {
    id: 1,
    name: "alpha",
    path: "/work/alpha",
    main_branch: "main",
    check: "",
    setup: "",
    conflict_zones: [],
    commands: [],
    review: false,
    auto_merge: false,
    archived: false,
    created: "2026-11-20 10:00",
    description: "",
    stack: [],
    goal: "",
    rules: "",
    links: [],
    max_runners: 2,
    ...over,
  };
}

/** Готовность проекта: `missing` — ключи невыполненных пунктов (по умолчанию выполнены все). */
export function readiness(missing: ReadinessKey[] = []): ProjectReadiness {
  const items = ReadinessKeySchema.options.map((key) => ({ key, label: READINESS_LABEL[key], done: !missing.includes(key) }));
  return { items, done: items.filter((i) => i.done).length, total: items.length };
}

export function task(over: Partial<Task> = {}): Task {
  return {
    id: "SPR-1-WEB-ADD_X",
    project_id: 1,
    title: "Сделать X",
    sprint: 1,
    area: "WEB",
    priority: "P2",
    status: "new",
    branch: "task/SPR-1-WEB-ADD_X",
    scope: [],
    depends_on: [],
    check: "",
    cost: 0,
    tokens: 0,
    returns: 0,
    created: "2026-11-20 10:00",
    updated: "2026-11-20 10:00",
    ...over,
  };
}

export function run(over: Partial<Run> = {}): Run {
  return {
    id: 7,
    project_id: 1,
    task_id: "SPR-1-WEB-ADD_X",
    agent: "dev-1",
    role: "worker",
    engine: "claude",
    started: "2026-11-20 10:00:00",
    status: "running",
    exit_code: null,
    seconds: 0,
    ...over,
  };
}

export function model(over: Partial<Model> = {}): Model {
  return {
    id: 1,
    provider: "anthropic",
    model_id: "claude-sonnet-5-5",
    connection: "cli",
    price_input: 3,
    price_output: 15,
    price_cache_read: 0.3,
    price_cache_write: 3.75,
    ...over,
  };
}

export function agent(over: Partial<Agent> = {}): Agent {
  return {
    id: 3,
    name: "dev-1",
    role: "worker",
    engine: "claude",
    allowed_commands: [],
    ...over,
  };
}

/** Готовый агент как его отдаёт `GET /api/agents/presets` (модель подобрана по каталогу). */
export function agentPreset(over: Partial<AgentPresetView> = {}): AgentPresetView {
  return {
    key: "dev",
    name: "dev",
    title: "Разработчик",
    summary: "Обычные задачи с тестами.",
    role: "worker",
    level: "middle",
    engine: "claude",
    model_tier: "mid",
    instruction: "Ты разработчик.\nПиши тесты.",
    allowed_commands: [],
    budget_usd: 3,
    model: "claude-sonnet-5-5",
    installed: false,
    ...over,
  };
}

const TIER_MODEL = { cheap: "claude-haiku-5-5", mid: "claude-sonnet-5-5", strong: "claude-opus-5-5" } as const;

/** Все девять готовых агентов из `@sheberhana/shared`, как их отдаёт сервис; `installed` — имена уже добавленных. */
export function agentPresets(installed: string[] = []): AgentPresetView[] {
  return AGENT_PRESETS.map((p) => ({ ...p, model: TIER_MODEL[p.model_tier], installed: installed.includes(p.name) }));
}

export function engineInfo(over: Partial<EngineInfo> = {}): EngineInfo {
  return { name: "claude", installed: true, version: "1.0.0", ...over };
}

export function dirListing(over: Partial<DirListing> = {}): DirListing {
  return {
    path: "/work",
    parent: "/",
    home: "/home/me",
    entries: [
      { name: "alpha", path: "/work/alpha", git: true },
      { name: "docs", path: "/work/docs", git: false },
    ],
    truncated: false,
    ...over,
  };
}

export function inspection(over: Partial<ProjectInspection> = {}): ProjectInspection {
  return {
    path: "/work/alpha",
    exists: true,
    is_dir: true,
    is_git: true,
    root: "/work/alpha",
    is_root: true,
    current_branch: "main",
    dirty: [],
    dirty_count: 0,
    connected: null,
    stacks: [{ dir: "", kind: "npm", why: "package.json" }],
    kit: {
      counts: { new: 2, work: 1, review: 0, hold: 0, done: 3, old: 0 },
      commands: ["sheberhana/sheber board"],
      check: "npm test",
      setup: null,
      notes: ["Найдена доска kit в sheberhana/"],
    },
    suggest: {
      name: { value: "alpha", why: "имя папки" },
      main_branch: { value: "main", why: "текущая ветка" },
      check: { value: "npm test", why: "package.json: scripts.test" },
      setup: { value: "npm ci", why: "package-lock.json" },
      commands: { value: ["npm run build"], why: "package.json: scripts" },
      conflict_zones: { value: ["package-lock.json"], why: "package-lock.json" },
    },
    warnings: ["В рабочей копии есть незакоммиченные изменения"],
    ...over,
  };
}

export function tryCheckResult(over: Partial<TryCheckResult> = {}): TryCheckResult {
  return { ok: true, code: 0, timed_out: false, seconds: 1.5, output: "ok", ...over };
}

export function kitImportResult(over: Partial<KitImportResult> = {}): KitImportResult {
  return {
    imported: [{ id: "SPR-1-WEB-ADD_X", status: "new", from: "new" }],
    skipped: [{ file: "sheberhana/done/SPR-1-WEB-OLD.md", reason: "уже есть" }],
    ...over,
  };
}

export function projectOverview(over: Partial<ProjectOverview> = {}): ProjectOverview {
  return {
    ...project(),
    path_exists: true,
    current_branch: "main",
    counts: { draft: 0, new: 1, work: 0, review: 0, hold: 0, done: 2, old: 0 },
    runners: 0,
    readiness: readiness(),
    ...over,
  };
}

// --- панель по всем проектам

export function dashboardAgent(over: Partial<DashboardAgent> = {}): DashboardAgent {
  return {
    project_id: 1,
    name: "dev-1",
    task_id: "SPR-1-WEB-ADD_X",
    idle: false,
    agent_id: 3,
    role: "worker",
    since: "2026-11-20 10:00:00",
    ...over,
  };
}

export function dashboardProject(over: Partial<DashboardProject> = {}): DashboardProject {
  return {
    id: 1,
    name: "alpha",
    path: "/work/alpha",
    state: "working",
    path_exists: true,
    counts: { draft: 0, new: 1, work: 1, review: 0, hold: 0, done: 2, old: 0 },
    agents: [dashboardAgent()],
    waiting: 0,
    usage_today: { cost_usd: 0.5, tokens: 1200 },
    usage_total: { cost_usd: 3.25, tokens: 54000 },
    last_event: {
      time: "2026-11-20 10:05:00",
      kind: "take",
      who: "dev-1",
      text: "взял в работу",
      task_id: "SPR-1-WEB-ADD_X",
    },
    ...over,
  };
}

export function dashboard(over: Partial<Dashboard> = {}): Dashboard {
  return {
    projects: [dashboardProject()],
    totals: {
      projects: 1,
      working: 1,
      waiting: 0,
      idle: 0,
      error: 0,
      agents: 1,
      usage_today: { cost_usd: 0.5, tokens: 1200 },
    },
    ...over,
  };
}

export function runner(over: Partial<Runner> = {}): Runner {
  return {
    project_id: 1,
    name: "dev-1",
    task_id: "SPR-1-WEB-ADD_X",
    alive: true,
    idle: false,
    agent_id: 3,
    role: "worker",
    since: "2026-11-20 10:00:00",
    ...over,
  };
}

export function feedItem(over: Partial<FeedItem> = {}): FeedItem {
  return {
    id: "e:12",
    kind: "approve",
    time: "2026-11-20 10:10:00",
    project_id: 1,
    project_name: "alpha",
    task_id: "SPR-1-WEB-ADD_X",
    task_title: "Сделать X",
    who: "rev-1",
    text: "всё хорошо",
    ...over,
  };
}

export function feedPage(over: Partial<FeedPage> = {}): FeedPage {
  return { items: [feedItem()], next_before: null, ...over };
}

export function attentionItem(over: Partial<AttentionItem> = {}): AttentionItem {
  return {
    kind: "hold",
    project_id: 1,
    project_name: "alpha",
    task_id: "SPR-1-WEB-ADD_X",
    title: "Сделать X",
    text: "нужно решение владельца",
    time: "2026-11-20 10:15:00",
    who: "dev-1",
    ...over,
  };
}

export function routingSettings(over: Partial<RoutingSettings> = {}): RoutingSettings {
  return { ...structuredClone(DEFAULT_ROUTING), ...over };
}

export function engineLimit(over: Partial<EngineLimit> = {}): EngineLimit {
  return { ...structuredClone(DEFAULT_ENGINE_LIMIT), ...over };
}

export function engineLimits(over: Partial<EngineLimits> = {}): EngineLimits {
  return { engines: { claude: engineLimit() }, ...over };
}

export function quotaPeriod(over: Partial<QuotaPeriod> = {}): QuotaPeriod {
  return {
    since: null,
    resets_at: null,
    spent_tokens: 0,
    spent_usd: 0,
    limit_tokens: null,
    limit_usd: null,
    left_tokens: null,
    left_usd: null,
    share: null,
    level: "none",
    ...over,
  };
}

export function engineQuota(over: Partial<EngineQuota> = {}): EngineQuota {
  return {
    engine: "claude",
    configured: false,
    window_hours: DEFAULT_ENGINE_LIMIT.window_hours,
    window: quotaPeriod(),
    week: quotaPeriod(),
    level: "none",
    hit: null,
    ...over,
  };
}

export function quota(over: Partial<Quota> = {}): Quota {
  return {
    now: "2026-11-20 10:15:00",
    engines: QUOTA_ENGINES.map((engine) => engineQuota({ engine })),
    ...over,
  };
}

export function projectRoutingView(over: Partial<ProjectRoutingView> = {}): ProjectRoutingView {
  const rules = DEFAULT_ROUTING.rules;
  return {
    project_id: 1,
    override: { rules: { easy: null, normal: null, hard: null }, escalate_after: null },
    effective: {
      rules: {
        easy: { rule: rules.easy, from: "global" },
        normal: { rule: rules.normal, from: "global" },
        hard: { rule: rules.hard, from: "global" },
      },
      escalate_after: DEFAULT_ROUTING.escalate_after,
      escalate_from: "global",
    },
    ...over,
  };
}

// --- планы

export function plan(over: Partial<Plan> = {}): Plan {
  return {
    id: 5,
    project_id: 1,
    goal: "Сделать X",
    kind: "tasks",
    status: "ready",
    engine: "claude",
    max_turns: 60,
    run_id: 9,
    summary: "Две задачи",
    questions: "",
    error: "",
    file_errors: [],
    created: "2026-11-20 10:00:00",
    updated: "2026-11-20 10:05:00",
    ...over,
  };
}

export function planListItem(over: Partial<PlanListItem> = {}): PlanListItem {
  return { ...plan(), tasks_total: 2, tasks_draft: 2, run: null, usage: null, ...over };
}

export function planDetail(over: Partial<PlanDetail> = {}): PlanDetail {
  const a = task({ id: "SPR-1-WEB-PART_A", title: "Часть A", status: "draft", plan_id: 5, scope: ["app/web/src/a.ts"] });
  const b = task({
    id: "SPR-1-WEB-PART_B",
    title: "Часть B",
    status: "draft",
    plan_id: 5,
    scope: ["app/web/src/a.ts"],
    depends_on: [a.id],
  });
  return {
    ...planListItem(),
    tasks: [a, b],
    issues: [
      { kind: "scope_overlap", level: "warning", task_ids: [a.id, b.id], text: "Обе задачи меняют app/web/src/a.ts" },
    ],
    ...over,
  };
}

export function planApproveResult(over: Partial<PlanApproveResult> = {}): PlanApproveResult {
  return {
    plan: plan({ status: "approved" }),
    published: ["SPR-1-WEB-PART_A", "SPR-1-WEB-PART_B"],
    left: [],
    ...over,
  };
}

// --- оркестр

export function orchestra(over: Partial<Orchestra> = {}): Orchestra {
  return {
    id: 7,
    project_id: 1,
    goal: "Сделать вход по почте",
    status: "running",
    autopilot: false,
    autopilot_swarm: false,
    max_rounds: 12,
    max_cost: 5,
    plan_id: null,
    main_task_id: null,
    report: "",
    created: "2026-11-27 10:00:00",
    updated: "2026-11-27 10:05:00",
    ...over,
  };
}

export function orchestraBuild(over: Partial<OrchestraBuild> = {}): OrchestraBuild {
  return {
    id: 11,
    orchestra_id: 7,
    number: 1,
    status: "running",
    summary: "",
    spec: "",
    contract: "",
    plan_id: null,
    created: "2026-11-27 10:00:00",
    updated: "2026-11-27 10:05:00",
    ...over,
  };
}

export function orchestraRole(over: Partial<OrchestraRole> = {}): OrchestraRole {
  return {
    id: 21,
    build_id: 11,
    key: "analyst",
    title: "Аналитик",
    rights: "worker",
    instruction: "Выясни, что нужно владельцу",
    agent_id: 3,
    phase: "need",
    knowledge: ["kb:3"],
    from_role: "analyst",
    ...over,
  };
}

export function orchestraMessage(over: Partial<OrchestraMessage> = {}): OrchestraMessage {
  return {
    id: 31,
    build_id: 11,
    author: "analyst",
    to: [],
    kind: "message",
    text: "Нужен вход по почте и паролю",
    reply_to: null,
    blocking: false,
    round: 1,
    run_id: 9,
    task_id: null,
    created: "2026-11-27 10:02:00",
    ...over,
  };
}

/** Деталь оркестра: первая сборка, две роли (`need` и `build`), системное сообщение и реплика аналитика. */
export function orchestraDetail(over: Partial<OrchestraDetail> = {}): OrchestraDetail {
  return {
    orchestra: orchestra(),
    build: orchestraBuild(),
    builds: [{ number: 1, status: "running" }],
    roles: [
      orchestraRole(),
      orchestraRole({
        id: 22,
        key: "backend",
        title: "Бэкенд-разработчик",
        instruction: "Предложи, как сделать сервис",
        agent_id: 4,
        phase: "build",
        knowledge: [],
        from_role: "backend",
      }),
    ],
    messages: [
      orchestraMessage({
        id: 30,
        author: "orchestrator",
        kind: "system",
        text: "Оркестр создан: Сделать вход по почте",
        round: 0,
        run_id: null,
        created: "2026-11-27 10:00:00",
      }),
      orchestraMessage(),
    ],
    stage: "need",
    writing: [],
    spent: { analyst: 0.12 },
    spent_total: 0.12,
    result: { state: "none", plan_id: null, error: "" },
    ...over,
  };
}

export function orchestraListItem(over: Partial<OrchestraListItem> = {}): OrchestraListItem {
  return {
    id: 7,
    goal: "Сделать вход по почте",
    status: "running",
    build: 1,
    messages: 2,
    created: "2026-11-27 10:00:00",
    updated: "2026-11-27 10:05:00",
    ...over,
  };
}

export function complexityEstimate(over: Partial<ComplexityEstimate> = {}): ComplexityEstimate {
  return { level: "normal", reason: "обычная правка в нескольких файлах", ...over };
}

export function complexityUsage(over: Partial<ComplexityUsage> = {}): ComplexityUsage {
  return {
    rows: [
      {
        level: "normal",
        tasks: 4,
        closed_tasks: 3,
        first_try_tasks: 2,
        first_try_share: 0.67,
        escalated_tasks: 1,
        runs: 6,
        tokens: 12000,
        cost_usd: 1.5,
      },
    ],
    strong: { engine: "claude", model: "claude-opus-5-5", actual_cost_usd: 1.5, cost_usd: 4.5, note: "" },
    ...over,
  };
}

// --- база знаний

export function kbPage(over: Partial<KbPage> = {}): KbPage {
  return {
    id: 3,
    project_id: 1,
    parent_id: null,
    kind: "overview",
    title: "Что строим",
    body: "Трекер задач для агентов.",
    position: 0,
    version: 2,
    updated_by: "owner",
    updated_by_kind: "owner",
    deleted: null,
    created: "2026-11-20 10:00:00",
    updated: "2026-11-20 10:05:00",
    ...over,
  };
}

export function kbTreeItem(over: Partial<KbTreeItem> = {}): KbTreeItem {
  const { body: _body, ...item } = kbPage();
  return { ...item, ...over };
}

export function kbTree(over: Partial<KbTree> = {}): KbTree {
  return { pages: [kbTreeItem()], blank: false, open_questions: 1, ...over };
}

export function kbVersion(over: Partial<KbVersion> = {}): KbVersion {
  return {
    page_id: 3,
    version: 1,
    title: "Что строим",
    kind: "overview",
    body: "Первая версия.",
    author: "owner",
    author_kind: "owner",
    note: "",
    created: "2026-11-20 10:00:00",
    ...over,
  };
}

export function kbQuestion(over: Partial<KbQuestion> = {}): KbQuestion {
  return {
    id: 7,
    project_id: 1,
    page_id: 3,
    plan_id: null,
    text: "Нужен ли вход по паролю?",
    asked_by: "dev-1",
    status: "open",
    answer: "",
    answered_by: null,
    answered: null,
    created: "2026-11-20 10:00:00",
    ...over,
  };
}

export function kbProposalView(over: Partial<KbProposalView> = {}): KbProposalView {
  return {
    id: 11,
    project_id: 1,
    plan_id: 5,
    page_id: 3,
    file: "kb/overview.md",
    title: "Что строим",
    kind: "overview",
    parent_id: null,
    body: "Новая версия.",
    base_version: 2,
    status: "pending",
    created: "2026-11-20 10:06:00",
    decided: null,
    current: { title: "Что строим", kind: "overview", body: "Трекер задач для агентов.", version: 2 },
    diff: [
      { op: "del", text: "Трекер задач для агентов." },
      { op: "add", text: "Новая версия." },
    ],
    stale: false,
    ...over,
  };
}

export function kbSearchResult(over: Partial<KbSearchResult> = {}): KbSearchResult {
  return { page_id: 3, title: "Что строим", kind: "overview", snippet: "…трекер задач…", ...over };
}

/** Образец сводки за прошлый день: у каждого списка по одному-двум событиям, расход с двумя исполнителями. */
export function dayReport(over: Partial<DayReport> = {}): DayReport {
  const t = (id: string, title: string, area = "WEB") => ({ id, title, area, owner: "dev-1" });
  return {
    date: "2026-11-24",
    done: [
      { ...t("SPR-1-WEB-ADD_A", "Кнопка сохранения"), time: "2026-11-24 11:00", merged: true },
      { ...t("SPR-1-API-ADD_B", "Лимит запросов", "API"), time: "2026-11-24 12:30", merged: false },
    ],
    merged: [{ ...t("SPR-1-WEB-ADD_A", "Кнопка сохранения"), time: "2026-11-24 11:05" }],
    bounced: [{ ...t("SPR-1-API-ADD_B", "Лимит запросов", "API"), time: "2026-11-24 12:40", reason: "конфликт в app/api.ts" }],
    held: [{ ...t("SPR-1-WEB-FIX_C", "Правка шапки"), time: "2026-11-24 15:00", reason: "нужен макет", kind: "hold" }],
    created: [{ ...t("SPR-1-WEB-ADD_D", "Новая страница"), time: "2026-11-24 09:00" }],
    usage: {
      tokens: 1_500_000,
      cost_usd: 12.5,
      runs: 7,
      by_agent: [
        { key: "dev-1", tokens: 1_000_000, cost_usd: 8, runs: 5 },
        { key: "lead", tokens: 500_000, cost_usd: 4.5, runs: 2 },
      ],
      by_model: [{ key: "claude-opus-5-5", tokens: 1_500_000, cost_usd: 12.5, runs: 7 }],
    },
    plan: null,
    ...over,
  };
}

/** Сводка за сегодняшний день: то же, что `dayReport`, плюс план. */
export function dayReportToday(date: string, over: Partial<DayReport> = {}): DayReport {
  return dayReport({
    date,
    plan: {
      in_work: [{ id: "SPR-1-WEB-ADD_W", title: "Задача в работе", area: "WEB", owner: "dev-2" }],
      in_review: [],
      ready: [
        { id: "SPR-1-WEB-ADD_R1", title: "Первая в очереди", area: "WEB" },
        { id: "SPR-1-API-ADD_R2", title: "Вторая в очереди", area: "API" },
      ],
      blocked: [{ id: "SPR-1-WEB-ADD_X", title: "Ждёт соседа", area: "WEB", reason: "ждёт SPR-1-API-ADD_R2" }],
      waiting_owner: [{ id: "SPR-1-WEB-FIX_C", title: "Правка шапки", area: "WEB", reason: "нужен макет", kind: "hold" }],
    },
    ...over,
  });
}

/** Общий отчёт дня: два проекта; итоги — суммы по отчётам проектов. Для сегодняшней даты у отчётов есть план. */
export function allDayReport(date: string, today = false, over: Partial<AllDayReport> = {}): AllDayReport {
  const alpha = today ? dayReportToday(date) : dayReport({ date });
  const beta = dayReport({
    date,
    done: [{ id: "SPR-2-WEB-ADD_E", title: "Страница входа", area: "WEB", owner: "dev-2", time: `${date} 14:00`, merged: true }],
    merged: [],
    bounced: [],
    held: [],
    created: [],
    usage: {
      tokens: 500_000,
      cost_usd: 2.5,
      runs: 2,
      by_agent: [{ key: "dev-2", tokens: 500_000, cost_usd: 2.5, runs: 2 }],
      by_model: [{ key: "claude-sonnet-5-5", tokens: 500_000, cost_usd: 2.5, runs: 2 }],
    },
    plan: today
      ? {
          in_work: [],
          in_review: [],
          ready: [{ id: "SPR-2-WEB-ADD_F", title: "Вторая страница", area: "WEB" }],
          blocked: [],
          waiting_owner: [{ id: "SPR-2-API-FIX_G", title: "Согласовать схему", area: "API", reason: "нужно решение", kind: "hold_owner" }],
        }
      : null,
  });
  return {
    date,
    today,
    totals: {
      done: 3,
      merged: 1,
      bounced: 1,
      usage: {
        tokens: 2_000_000,
        cost_usd: 15,
        runs: 9,
        by_agent: [
          { key: "dev-1", tokens: 1_000_000, cost_usd: 8, runs: 5 },
          { key: "dev-2", tokens: 500_000, cost_usd: 2.5, runs: 2 },
          { key: "lead", tokens: 500_000, cost_usd: 4.5, runs: 2 },
        ],
        by_model: [
          { key: "claude-opus-5-5", tokens: 1_500_000, cost_usd: 12.5, runs: 7 },
          { key: "claude-sonnet-5-5", tokens: 500_000, cost_usd: 2.5, runs: 2 },
        ],
      },
    },
    projects: [
      { project_id: 1, project_name: "alpha", report: alpha },
      { project_id: 2, project_name: "beta", report: beta },
    ],
    ...over,
  };
}

export function allDayList(): AllDayList {
  return [
    { date: "2026-11-25", done: 0, merged: 0, cost_usd: 0, projects: 0 },
    { date: "2026-11-24", done: 3, merged: 1, cost_usd: 15, projects: 2 },
    { date: "2026-11-23", done: 1, merged: 1, cost_usd: 3, projects: 1 },
  ];
}

export function dayList(): DayList {
  return [
    { date: "2026-11-25", done: 0, merged: 0, cost_usd: 0 },
    { date: "2026-11-24", done: 2, merged: 1, cost_usd: 12.5 },
    { date: "2026-11-23", done: 1, merged: 1, cost_usd: 3 },
  ];
}
