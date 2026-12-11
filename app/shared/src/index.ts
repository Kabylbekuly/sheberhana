export const APP_NAME = "sheberhana";

// Файл сливается встроенным git union (.gitattributes). Правило: у каждого модуля один блок,
// блок начинается строкой-меткой «// ── ./имя.ts», за ней export { … } / export type { … } этого модуля.
// Новый модуль — новый блок со своей меткой в конце файла; новое имя — внутрь блока своего модуля.
// Уникальная первая строка не даёт union склеить начала двух блоков, дописанных параллельно.
// Проверяет test/index-blocks.test.ts.

// ── ./index-a.ts
export * from "./index-a.ts";
// ── ./index-b.ts
export * from "./index-b.ts";
// ── ./index-c.ts
export * from "./index-c.ts";
// ── ./index-d.ts
export * from "./index-d.ts";
// ── ./chat-role.ts
export * from "./chat-role.ts";
// ── ./chat-quote.ts
export * from "./chat-quote.ts";
// ── ./docs-list.ts
export * from "./docs-list.ts";
// ── ./sandbox-mode.ts
export { SandboxModeSchema, DEFAULT_SANDBOX_MODE, SandboxModeViewSchema, ClaudeTokenStatusSchema, SandboxModeStateSchema } from "./sandbox-mode.ts";
export type { SandboxMode, SandboxModeView, ClaudeTokenStatus, SandboxModeState } from "./sandbox-mode.ts";
// ── ./usage-overview.ts
export { UsageDaySchema, UsageOverviewSchema } from "./usage-overview.ts";
export type { UsageDay, UsageOverview } from "./usage-overview.ts";
// ── ./live.ts
export {
  DEFAULT_LIVE_WAIT_MIN,
  LIVE_WAIT_MIN_MAX,
  LIVE_INPUT_MAX,
  LiveStateKindSchema,
  LiveModeSchema,
  LiveSessionSchema,
  LiveInputSchema,
  LiveDeliveredSchema,
  LiveInputResultSchema,
} from "./live.ts";
export type { LiveStateKind, LiveMode, LiveSession, LiveInput, LiveDelivered, LiveInputResult } from "./live.ts";
// ── ./task-panel.ts
export {
  TASK_FILE_VIEW_MAX,
  TASK_TREE_DIR_MAX,
  TaskPanelBlockersSchema,
  DoneCheckStateSchema,
  VerifyStateSchema,
  TaskPanelChecksSchema,
  TaskPanelSchema,
  CiStateSchema,
  TaskCiSchema,
  TaskTreeEntrySchema,
  TaskTreeSchema,
  TaskFileViewSchema,
} from "./task-panel.ts";
export type {
  TaskPanelBlockers,
  DoneCheckState,
  VerifyState,
  TaskPanelChecks,
  TaskPanel,
  CiState,
  TaskCi,
  TaskTreeEntry,
  TaskTree,
  TaskFileView,
} from "./task-panel.ts";
// ── ./owner-todos.ts
export { OwnerTodoSchema, OwnerTodoListSchema } from "./owner-todos.ts";
export type { OwnerTodo, OwnerTodoList } from "./owner-todos.ts";
// ── ./agent-state.ts
export * from "./agent-state.ts";
// ── ./process-memory.ts
export * from "./process-memory.ts";
// ── ./run-search.ts
export * from "./run-search.ts";
// ── ./agent-stats.ts
export * from "./agent-stats.ts";
// ── ./stall.ts
export * from "./stall.ts";
// ── ./doc-work.ts
export * from "./doc-work.ts";
