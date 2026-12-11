// Часть баррель-файла index.ts (без изменения поведения): блоки экспорта под метками модулей, правила — в шапке index.ts.
// ── ./health.ts
export { HealthSchema } from "./health.ts";
export type { Health } from "./health.ts";
// ── ./api.ts
export { ApiErrorSchema } from "./api.ts";
export type { ApiError } from "./api.ts";
// ── ./task.ts
export {
  TaskSchema,
  TaskStatusSchema,
  PrioritySchema,
  TaskIdSchema,
  ComplexitySchema,
  isFreeScope,
  cardIncomplete,
  cardBodyGaps,
  cardIncompleteFrom,
  CARD_INCOMPLETE_PREFIX,
  LensKeySchema,
  FindingSeveritySchema,
  LensFindingSchema,
  DEFAULT_REVIEW_LENSES,
  DEFAULT_REVIEW_LENSES_FROM,
  TaskEventSchema,
  TaskEventKindSchema,
  TaskDetailSchema,
  DateTimeSchema,
  SwarmStatsSchema,
} from "./task.ts";
export type {
  Task,
  TaskStatus,
  Priority,
  Complexity,
  LensKey,
  FindingSeverity,
  LensFinding,
  TaskEvent,
  TaskEventKind,
  TaskDetail,
  SwarmStats,
} from "./task.ts";
// ── ./task.ts — задачи для человека (SPR-46)
export { TaskKindSchema, isHumanTask, DoneHumanSchema, AssignTaskSchema } from "./task.ts";
export type { TaskKind, DoneHuman, AssignTask } from "./task.ts";
// ── ./task.ts — галочки строгости (доверять агенту по умолчанию, 09.12.2026)
export { isTrusted, defaultVerifyAgent } from "./task.ts";
export type { StrictFlags } from "./task.ts";
// ── ./routing.ts
export {
  COMPLEXITY_ORDER,
  COMPLEXITY_LABEL,
  ModelSourceSchema,
  MODEL_PRECEDENCE,
  MODEL_SOURCE_LABEL,
  RoutingRuleSchema,
  RoutingRulesSchema,
  ByAreaSchema,
  RoutingSettingsSchema,
  DEFAULT_ROUTING,
  ProjectRoutingSchema,
  EMPTY_PROJECT_ROUTING,
  RuleFromSchema,
  EffectiveRoutingSchema,
  ProjectRoutingViewSchema,
  ComplexityEstimateRequestSchema,
  ComplexityEstimateSchema,
  ComplexityUsageRowSchema,
  ComplexityUsageSchema,
} from "./routing.ts";
export type {
  ModelSource,
  RoutingRule,
  RoutingRules,
  ByArea,
  RoutingSettings,
  ProjectRouting,
  RuleFrom,
  EffectiveRouting,
  ProjectRoutingView,
  ComplexityEstimateRequest,
  ComplexityEstimate,
  ComplexityUsageRow,
  ComplexityUsage,
} from "./routing.ts";
// ── ./engine-account.ts
export {
  DEFAULT_ACCOUNT_ID,
  ACCOUNT_ENGINES,
  AccountIdSchema,
  AccountLabelSchema,
  AccountEngineSchema,
  EngineAccountRefSchema,
  EngineAccountConfigSchema,
  EngineAccountsConfigSchema,
  accountIdOf,
  accountOrder,
  pickAccount,
} from "./engine-account.ts";
export type {
  AccountId,
  AccountEngine,
  EngineAccountRef,
  EngineAccountConfig,
  EngineAccountsConfig,
  AccountLimitWindow,
  AccountCandidate,
  AccountPick,
} from "./engine-account.ts";
// ── ./quota.ts
export {
  QUOTA_ENGINES,
  QUOTA_WARN_SHARE,
  EngineNameSchema,
  WeekStartSchema,
  EngineLimitSchema,
  DEFAULT_ENGINE_LIMIT,
  EngineLimitsSchema,
  EMPTY_ENGINE_LIMITS,
  EngineLimitHitSchema,
  QuotaLevelSchema,
  QuotaPeriodSchema,
  EngineQuotaSchema,
  QuotaSchema,
  quotaLevel,
  worstLevel,
} from "./quota.ts";
export type {
  EngineLimit,
  EngineLimits,
  WeekStart,
  EngineLimitHit,
  QuotaLevel,
  QuotaPeriod,
  EngineQuota,
  Quota,
} from "./quota.ts";
// ── ./plan-usage.ts
export {
  PLAN_ENGINES,
  DEFAULT_PLAN_THRESHOLD_PCT,
  PlanSourceSchema,
  PlanWindowSchema,
  PlanProviderSchema,
  PlanStatsSchema,
  PlanUsageSchema,
  PlanUsageSettingsSchema,
} from "./plan-usage.ts";
export type { PlanSource, PlanWindow, PlanProvider, PlanStats, PlanUsage, PlanUsageSettings } from "./plan-usage.ts";
// ── ./look-around.ts
export {
  LOOK_AROUND_MAX,
  LOOK_AROUND_INTERVAL_MIN,
  LookRuleSchema,
  LookActionKindSchema,
  LookActionSchema,
  LookStatusSchema,
  LookSuggestionSchema,
  LookRunSchema,
  LookAroundSchema,
  LookAroundSettingsSchema,
  LookActResultSchema,
} from "./look-around.ts";
export type {
  LookRule,
  LookActionKind,
  LookAction,
  LookStatus,
  LookSuggestion,
  LookRun,
  LookAround,
  LookAroundSettings,
  LookActResult,
} from "./look-around.ts";
// ── ./day.ts
export {
  DayDateSchema,
  DAY_LIST_DEFAULT,
  DAY_LIST_MAX,
  DayTaskSchema,
  DayDoneTaskSchema,
  DayEventTaskSchema,
  DayBouncedTaskSchema,
  DayHoldKindSchema,
  DayHeldTaskSchema,
  DayUsageRowSchema,
  DayUsageSchema,
  DayBlockedTaskSchema,
  DayWaitingTaskSchema,
  DayPlanSchema,
  DayReportSchema,
  DayListItemSchema,
  DayListSchema,
  DayListQuerySchema,
  AllDayTotalsSchema,
  AllDayProjectSchema,
  AllDayReportSchema,
  AllDayListItemSchema,
  AllDayListSchema,
} from "./day.ts";
export type {
  DayTask,
  DayDoneTask,
  DayEventTask,
  DayBouncedTask,
  DayHoldKind,
  DayHeldTask,
  DayUsageRow,
  DayUsage,
  DayBlockedTask,
  DayWaitingTask,
  DayPlan,
  DayReport,
  DayListItem,
  DayList,
  DayListQuery,
  AllDayTotals,
  AllDayProject,
  AllDayReport,
  AllDayListItem,
  AllDayList,
} from "./day.ts";
// ── ./project.ts
export {
  ProjectSchema,
  CreateProjectSchema,
  DemoProjectRequestSchema,
  DemoProjectResultSchema,
  UpdateProjectSchema,
  ProjectLinkSchema,
  PROJECT_DESCRIPTION_MAX,
  PROJECT_GOAL_MAX,
  PROJECT_RULES_MAX,
  PROJECT_STACK_MAX,
  PROJECT_LINKS_MAX,
  MAX_RUNNERS_MIN,
  MAX_RUNNERS_MAX,
  DEFAULT_MAX_RUNNERS,
  ReadinessKeySchema,
  READINESS_LABEL,
  ReadinessItemSchema,
  ProjectReadinessSchema,
  projectReadiness,
  projectProfile,
  WORKFLOW_PATH,
  WorkflowSchema,
  ProjectWorkflowSchema,
  GitGuardEntrySchema,
  GitGuardViewSchema,
} from "./project.ts";
export type {
  Project,
  CreateProject,
  DemoProjectRequest,
  DemoProjectResult,
  UpdateProject,
  ProjectLink,
  ProjectProfile,
  ProjectProfileKey,
  WithOptionalProfile,
  ReadinessKey,
  ReadinessItem,
  ProjectReadiness,
  ReadinessFacts,
  Workflow,
  ProjectWorkflow,
  GitGuardEntry,
  GitGuardView,
} from "./project.ts";
// ── ./autoplay.ts
export {
  AUTOPLAY_EVENING,
  isValidIsoWithZone,
  AutoplayUntilSchema,
  AutoplayUpdateSchema,
  AutoplayStateSchema,
} from "./autoplay.ts";
export type { AutoplayUpdate, AutoplayState } from "./autoplay.ts";
// ── ./project-setup.ts
export {
  DirEntrySchema,
  DirListingSchema,
  SuggestionSchema,
  StringSuggestionSchema,
  ListSuggestionSchema,
  StackKindSchema,
  StackSchema,
  KitCountsSchema,
  KitBoardSchema,
  ProjectInspectionSchema,
  InspectRequestSchema,
  TryCheckSchema,
  TryCheckResultSchema,
  KitImportResultSchema,
  TaskCountsSchema,
  ProjectOverviewSchema,
} from "./project-setup.ts";
export type {
  DirEntry,
  DirListing,
  StringSuggestion,
  ListSuggestion,
  StackKind,
  Stack,
  KitCounts,
  KitBoard,
  ProjectInspection,
  InspectRequest,
  TryCheck,
  TryCheckResult,
  KitImportResult,
  TaskCounts,
  ProjectOverview,
} from "./project-setup.ts";
// ── ./agent.ts
export {
  AgentLevelSchema,
  LEVEL_LABELS,
  LEVEL_DESCRIPTIONS,
  AgentRoleSchema,
  AgentSchema,
  AgentNameSchema,
  AgentCommandSchema,
  CreateAgentSchema,
  UpdateAgentSchema,
  ROLE_RIGHTS,
} from "./agent.ts";
export type { AgentLevel, AgentRole, Agent, CreateAgent, UpdateAgent, RoleRights } from "./agent.ts";
// ── ./agent-presets.ts
export { AGENT_PRESETS, MODEL_TIER_CANDIDATES, ModelTierSchema, AgentPresetSchema } from "./agent-presets.ts";
export type { AgentPreset, ModelTier } from "./agent-presets.ts";
// ── ./model.ts
export { ModelSchema, CreateModelSchema, UpdateModelSchema, DiscoveredModelSchema, EngineModelsDiscoverySchema } from "./model.ts";
export type { Model, CreateModel, UpdateModel, DiscoveredModel, EngineModelsDiscovery } from "./model.ts";
// ── ./role.ts
export {
  RoleSchema,
  RoleKeySchema,
  CreateRoleSchema,
  UpdateRoleSchema,
  ROLE_KEY_RE,
  STARTUP_ROLES,
} from "./role.ts";
export type { Role, CreateRole, UpdateRole, StartupRole } from "./role.ts";
// ── ./run.ts
export {
  RunStepSchema,
  TaskWithRunStepSchema,
  TaskDetailWithRunStepSchema,
  DateTimeSecSchema,
  RunSchema,
  UsageFieldsSchema,
  UsageSchema,
  UsageByEnum,
  UsageCutEnum,
  UsagePeriodEnum,
  UsageRowSchema,
  UsageSummarySchema,
  UsageLimitSchema,
  UsageReconcileRowSchema,
  COST_DRIFT_PCT,
  COST_DRIFT_MIN_USD,
  CostDriftSchema,
  UsageReconcileSchema,
} from "./run.ts";
export type {
  RunStep,
  TaskWithRunStep,
  TaskDetailWithRunStep,
  Run,
  Usage,
  UsageBy,
  UsageCut,
  UsagePeriod,
  UsageRow,
  UsageSummary,
  UsageLimit,
  UsageReconcileRow,
  CostDrift,
  UsageReconcile,
} from "./run.ts";
