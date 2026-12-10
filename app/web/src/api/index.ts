/**
 * Клиент сервиса по областям. Новый вызов и его ключ запроса добавляют в файл своей области
 * (`tasks.ts`, `kb.ts`, …) — этот файл и `../api.ts` при этом не правят: вызовы уходят наружу через
 * `export *`, ключи — через `<область>Keys`. Сюда заглядывают, только когда появляется новая область.
 */
import { agentsKeys } from "./agents.ts";
import { auditKeys } from "./audit.ts";
import { automationsKeys } from "./automations.ts";
import { autoplayKeys } from "./autoplay.ts";
import { autopilotKeys } from "./autopilot.ts";
import { backupKeys } from "./backup.ts";
import { chatsKeys } from "./chats.ts";
import { dashboardKeys } from "./dashboard.ts";
import { daysKeys } from "./days.ts";
import { decisionsKeys } from "./decisions.ts";
import { enginesKeys } from "./engines.ts";
import { examsKeys } from "./exams.ts";
import { filesKeys } from "./files.ts";
import { ideasKeys } from "./ideas.ts";
import { kbKeys } from "./kb.ts";
import { limitsKeys } from "./limits.ts";
import { liveKeys } from "./live.ts";
import { taskPanelKeys } from "./task-panel.ts";
import { lookAroundKeys } from "./look-around.ts";
import { mcpKeys } from "./mcp.ts";
import { modelsKeys } from "./models.ts";
import { notificationsKeys } from "./notifications.ts";
import { orchestrasKeys } from "./orchestras.ts";
import { ownerTodosKeys } from "./owner-todos.ts";
import { passportKeys } from "./passport.ts";
import { planUsageKeys } from "./plan-usage.ts";
import { plansKeys } from "./plans.ts";
import { previewKeys } from "./preview.ts";
import { processMemoryKeys } from "./process-memory.ts";
import { projectsKeys } from "./projects.ts";
import { ratingsKeys } from "./ratings.ts";
import { roadmapKeys } from "./roadmap.ts";
import { rolesKeys } from "./roles.ts";
import { roomAssignKeys } from "./room-assign.ts";
import { roomMetricsKeys } from "./room-metrics.ts";
import { roomTelegramKeys } from "./room-telegram.ts";
import { roomsKeys } from "./rooms.ts";
import { routingKeys } from "./routing.ts";
import { runsKeys } from "./runs.ts";
import { tasksKeys } from "./tasks.ts";
import { treeKeys } from "./tree.ts";
import { usageKeys } from "./usage.ts";
import { usersKeys } from "./users.ts";
import { workDocsKeys } from "./work-docs.ts";
import { meKeys } from "./me.ts";

export { ApiError, ME, request, requestText } from "./client.ts";
export * from "./agents.ts";
export * from "./audit.ts";
export * from "./automations.ts";
export * from "./autoplay.ts";
export * from "./autopilot.ts";
export * from "./backup.ts";
export * from "./chats.ts";
export * from "./dashboard.ts";
export * from "./days.ts";
export * from "./decisions.ts";
export * from "./engines.ts";
export * from "./exams.ts";
export * from "./files.ts";
export * from "./health.ts";
export * from "./ideas.ts";
export * from "./kb.ts";
export * from "./limits.ts";
export * from "./live.ts";
export * from "./task-panel.ts";
export * from "./look-around.ts";
export * from "./mcp.ts";
export * from "./models.ts";
export * from "./notifications.ts";
export * from "./orchestras.ts";
export * from "./owner-todos.ts";
export * from "./passport.ts";
export * from "./plans.ts";
export * from "./preview.ts";
export * from "./process-memory.ts";
export * from "./projects.ts";
export * from "./ratings.ts";
export * from "./roadmap.ts";
export * from "./roles.ts";
export * from "./room-assign.ts";
export * from "./room-metrics.ts";
export * from "./room-telegram.ts";
export * from "./room-discussion.ts";
export * from "./rooms.ts";
export * from "./routing.ts";
export * from "./run-feed.ts";
export * from "./runs.ts";
export * from "./tasks.ts";
export * from "./tree.ts";
export * from "./plan-usage.ts";
export * from "./usage.ts";
export * from "./users.ts";
export * from "./work-docs.ts";
export * from "./me.ts";

/** Ключи запросов: ими пользуются все страницы и `events.ts`. Собираются из ключей областей. */
export const qk = {
  ...agentsKeys,
  ...auditKeys,
  ...automationsKeys,
  ...autoplayKeys,
  ...autopilotKeys,
  ...backupKeys,
  ...chatsKeys,
  ...dashboardKeys,
  ...daysKeys,
  ...decisionsKeys,
  ...enginesKeys,
  ...examsKeys,
  ...filesKeys,
  ...ideasKeys,
  ...kbKeys,
  ...limitsKeys,
  ...liveKeys,
  ...taskPanelKeys,
  ...lookAroundKeys,
  ...mcpKeys,
  ...modelsKeys,
  ...notificationsKeys,
  ...orchestrasKeys,
  ...ownerTodosKeys,
  ...passportKeys,
  ...planUsageKeys,
  ...plansKeys,
  ...previewKeys,
  ...processMemoryKeys,
  ...projectsKeys,
  ...ratingsKeys,
  ...roadmapKeys,
  ...rolesKeys,
  ...roomAssignKeys,
  ...roomMetricsKeys,
  ...roomTelegramKeys,
  ...roomsKeys,
  ...routingKeys,
  ...runsKeys,
  ...tasksKeys,
  ...treeKeys,
  ...usageKeys,
  ...usersKeys,
  ...workDocsKeys,
  ...meKeys,
};
