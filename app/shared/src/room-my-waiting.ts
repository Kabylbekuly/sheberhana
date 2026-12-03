import { z } from "zod";
import { AttentionItemSchema } from "./dashboard.ts";
import { DateTimeSecSchema } from "./run.ts";

// Личное «Ждёт меня» и напоминания (docs/TEAM-CHAT.md, этап 4 «Команда»): ответ GET /api/me/waiting,
// тело и ответ POST /api/me/reminders/read (маршруты server/src/api/my-waiting.ts).

export const MyWaitingKindSchema = z.enum(["signal", "author", "retest", "task", "conclusion", "due", "duty", "mention"]);
export type MyWaitingKind = z.infer<typeof MyWaitingKindSchema>;

export const MyWaitingItemSchema = z.object({
  kind: MyWaitingKindSchema,
  project_id: z.number().int(),
  project_name: z.string(),
  topic_num: z.number().int().nullable(),
  task_id: z.string().nullable(),
  title: z.string(),
  text: z.string(),
  since: DateTimeSecSchema,
  /** Срок первого напоминания; у упоминаний и зовов — null. */
  deadline: DateTimeSecSchema.nullable(),
  overdue: z.boolean(),
  /** Сколько напоминаний уже ушло (0–3). */
  stage: z.number().int().min(0).max(3),
  /** От кого ждут (имена). */
  who: z.array(z.string()),
  /** Ждут именно меня; false — чужое просроченное (только у владельца). */
  mine: z.boolean(),
  link: z.string(),
});
export type MyWaitingItem = z.infer<typeof MyWaitingItemSchema>;

export const MyReminderChannelSchema = z.enum(["dm", "group", "site"]);
export type MyReminderChannel = z.infer<typeof MyReminderChannelSchema>;

export const MyReminderSchema = z.object({
  id: z.number().int(),
  project_id: z.number().int(),
  stage: z.number().int(),
  text: z.string(),
  link: z.string(),
  channel: MyReminderChannelSchema,
  sent: z.string(),
  read: z.boolean(),
});
export type MyReminder = z.infer<typeof MyReminderSchema>;

export const MyWaitingSchema = z.object({
  user: z.object({ id: z.number().int(), name: z.string(), owner: z.boolean() }),
  items: z.array(MyWaitingItemSchema),
  /** Только владельцу: «ждёт меня» главной (задачи, планы, чат). */
  attention: z.array(AttentionItemSchema).optional(),
  reminders: z.array(MyReminderSchema),
  unread: z.number().int().min(0),
});
export type MyWaiting = z.infer<typeof MyWaitingSchema>;

/** POST /api/me/reminders/read — все или до id включительно. */
export const ReadRemindersSchema = z.object({ up_to: z.number().int().positive().optional() }).default({});
export type ReadReminders = z.infer<typeof ReadRemindersSchema>;

/** Ответ: сколько отмечено. */
export const ReadRemindersResultSchema = z.object({ marked: z.number().int().min(0) });
export type ReadRemindersResult = z.infer<typeof ReadRemindersResultSchema>;
