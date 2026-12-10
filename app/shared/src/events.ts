import { z } from "zod";
import { TaskEventSchema, TaskIdSchema, TaskSchema } from "./task.ts";
import { DateTimeSecSchema, RunSchema, RunStepSchema, UsageSchema } from "./run.ts";
import { EngineEventSchema } from "./engine.ts";
import { AgentRoleSchema } from "./agent.ts";
import { PlanSchema } from "./plan.ts";
import { OrchestraMessageSchema, OrchestraSchema } from "./orchestra.ts";
import { NotificationSchema } from "./notifications.ts";
import { RoomMessageViewSchema, RoomTopicSchema } from "./room.ts";
import { ChatMessageSchema, ChatSchema, ChatTurnStateSchema } from "./chat.ts";
import { ChatCritiqueStateSchema } from "./chat-role.ts";
import { LiveSessionSchema } from "./live.ts";
import { AgentStateSnapshotSchema } from "./agent-state.ts";

/** Наибольший кусок текста модели в событии chat.step. */
const CHAT_STEP_TEXT_MAX = 4000;

export const RunnerSchema = z.object({
  project_id: z.number().int(),
  name: z.string(),
  task_id: z.string().nullable(),
  alive: z.boolean(),
  idle: z.boolean(),
  reason: z.string().optional(),
  agent_id: z.number().int().optional(),
  role: AgentRoleSchema.optional(),
  /** Когда исполнитель запущен. */
  since: DateTimeSecSchema.optional(),
  /**
   * Начало текущей паузы по памяти. Есть только пока пауза идёт; после resume поля нет.
   * Текущий интервал в memory_paused_ms не входит до resume.
   */
  memory_paused_since: DateTimeSecSchema.optional(),
  /**
   * Сумма завершённых пауз по памяти за жизнь исполнителя, мс. Новый исполнитель начинает с нуля;
   * нет поля — пауз не было.
   */
  memory_paused_ms: z.number().int().nonnegative().optional(),
  /** Точное состояние агента от движка; нет сигнала — поля нет. */
  agent_state: AgentStateSnapshotSchema.nullable().optional(),
});
export type Runner = z.infer<typeof RunnerSchema>;

/** Слоты одного вида проверок: сколько идёт, сколько ждёт слот и текущий лимит. */
export const CheckLaneStatsSchema = z.object({
  running: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
});
export type CheckLaneStats = z.infer<typeof CheckLaneStatsSchema>;

/** Ответ GET /api/checks: полные (check_slots) и быстрые (fast_check_slots) проверки на машине и итоги. */
export const CheckSlotStatsSchema = z.object({
  full: CheckLaneStatsSchema,
  fast: CheckLaneStatsSchema,
  running: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
});
export type CheckSlotStats = z.infer<typeof CheckSlotStatsSchema>;

export const ServerEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("task.changed"), project_id: z.number().int(), task: TaskSchema }),
  z.object({
    type: z.literal("task.event"),
    project_id: z.number().int(),
    task_id: TaskIdSchema,
    event: TaskEventSchema,
  }),
  z.object({ type: z.literal("run.started"), run: RunSchema }),
  z.object({
    type: z.literal("run.step"),
    run_id: z.number().int(),
    project_id: z.number().int(),
    task_id: z.string().nullable(),
    step: RunStepSchema.nullable(),
  }),
  z.object({
    type: z.literal("run.event"),
    run_id: z.number().int(),
    project_id: z.number().int(),
    task_id: z.string().nullable(),
    event: EngineEventSchema,
  }),
  z.object({ type: z.literal("run.finished"), run: RunSchema, usage: UsageSchema.nullable() }),
  // живая сессия задачи (окно «Терминал»): работает, ждёт ответа, остановлена владельцем или закрылась (live: false)
  z.object({ type: z.literal("live.state"), project_id: z.number().int(), task_id: TaskIdSchema, session: LiveSessionSchema }),
  RunnerSchema.extend({ type: z.literal("runner.state") }),
  z.object({ type: z.literal("plan.changed"), project_id: z.number().int(), plan: PlanSchema }),
  z.object({ type: z.literal("kb.changed"), project_id: z.number().int(), page_id: z.number().int().nullable() }),
  z.object({ type: z.literal("orchestra.changed"), project_id: z.number().int(), orchestra: OrchestraSchema }),
  z.object({
    type: z.literal("orchestra.message"),
    project_id: z.number().int(),
    orchestra_id: z.number().int(),
    build: z.number().int().min(1),
    message: OrchestraMessageSchema,
  }),
  z.object({
    type: z.literal("orchestra.typing"),
    project_id: z.number().int(),
    orchestra_id: z.number().int(),
    build: z.number().int().min(1),
    writing: z.array(z.string()),
  }),
  // чат команды (docs/TEAM-CHAT.md): topic_num — номер темы, null — общий чат комнаты
  z.object({
    type: z.literal("room.message"),
    project_id: z.number().int(),
    room_id: z.number().int(),
    topic_num: z.number().int().min(1).nullable(),
    message: RoomMessageViewSchema,
  }),
  /** Тема создана или изменилась: статус, поля, предложения, голоса, связи. */
  z.object({ type: z.literal("room.topic"), project_id: z.number().int(), room_id: z.number().int(), topic: RoomTopicSchema }),
  /** Кто из агентов сейчас пишет в общий чат или тему (ключи участников). */
  z.object({
    type: z.literal("room.typing"),
    project_id: z.number().int(),
    room_id: z.number().int(),
    topic_num: z.number().int().min(1).nullable(),
    writing: z.array(z.string()),
  }),
  // чат проекта (SPR-58): чат создан или изменён, новое сообщение, шаг модели, состояние хода
  z.object({ type: z.literal("chat.changed"), project_id: z.number().int(), chat: ChatSchema }),
  z.object({
    type: z.literal("chat.message"),
    project_id: z.number().int(),
    chat_id: z.number().int(),
    message: ChatMessageSchema,
  }),
  z.object({
    type: z.literal("chat.step"),
    project_id: z.number().int(),
    chat_id: z.number().int(),
    run_id: z.number().int(),
    step: RunStepSchema.nullable(),
    /** Кусок текста модели по ходу ответа. */
    text: z.string().max(CHAT_STEP_TEXT_MAX).optional(),
  }),
  ChatTurnStateSchema.extend({ type: z.literal("chat.turn"), project_id: z.number().int() }),
  /** Критика ролей (SPR-60): какие роли чата сейчас отвечают; пустой running — критика закончилась. */
  ChatCritiqueStateSchema.extend({ type: z.literal("chat.critique"), project_id: z.number().int() }),
  /** Живое состояние карточек чата изменилось (SPR-59): перечитать GET …/chats/:id/links. */
  z.object({ type: z.literal("chat.cards"), project_id: z.number().int(), chat_id: z.number().int() }),
  z.object({
    type: z.literal("notification"),
    project_id: z.number().int(),
    notification: NotificationSchema,
  }),
]);
export type ServerEvent = z.infer<typeof ServerEventSchema>;
