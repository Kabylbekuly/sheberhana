import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";

/** Начальный prev_hash для первой записи цепочки audit_log. */
export const AUDIT_GENESIS_HASH = "0".repeat(64);

/** SHA-256 хеш в шестнадцатеричном виде (64 символа). */
export const AuditHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * Исполнитель действия в журнале audit_log:
 * `owner`, `owner@phone` (владелец с телефона, вход по паре), `user:<id>` (человек, SPR-46), `agent:<имя>`, `mcp`,
 * `automation:<id>`, `system`.
 */
export const AuditActorSchema = z.string().regex(/^(owner|owner@phone|mcp|system|user:[1-9]\d*|agent:.+|automation:.+)$/);
export type AuditActor = z.infer<typeof AuditActorSchema>;

/** Одна запись журнала действий audit_log. */
export const AuditEntrySchema = z.object({
  id: z.number().int().positive(),
  at: DateTimeSecSchema,
  actor: AuditActorSchema,
  action: z.string().min(1),
  target: z.string(),
  project_id: z.number().int().positive().nullable(),
  details: z.record(z.string(), z.unknown()),
  prev_hash: AuditHashSchema,
  hash: AuditHashSchema,
  /** Имя человека при выдаче, если actor — `user:<id>` (SPR-46-SERVER-USER_LOGIN); в хеш не входит. */
  actor_name: z.string().optional(),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

const IntFromString = z.string().regex(/^\d+$/).transform(Number);

/** Параметры GET /api/audit. */
export const AuditListQuerySchema = z.object({
  project: IntFromString.pipe(z.number().int().positive()).optional(),
  actor: z.string().trim().min(1).optional(),
  limit: IntFromString.pipe(z.number().int().min(1).max(200)).default(50),
  before: IntFromString.pipe(z.number().int().positive()).optional(),
});
export type AuditListQuery = z.infer<typeof AuditListQuerySchema>;

/** Страница журнала действий (от новых к старым). */
export const AuditPageSchema = z.object({
  items: z.array(AuditEntrySchema),
  /** Курсор `before` (id последней записи); null — дальше нет. */
  next_before: z.number().int().nullable(),
});
export type AuditPage = z.infer<typeof AuditPageSchema>;

/** Ответ GET /api/audit/verify: проверка целостности цепочки хешей. */
export const AuditVerifySchema = z.object({
  ok: z.boolean(),
  checked: z.number().int().nonnegative(),
  broken_at: z.number().int().positive().optional(),
});
export type AuditVerify = z.infer<typeof AuditVerifySchema>;
