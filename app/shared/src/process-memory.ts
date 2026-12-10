import { z } from "zod";

/**
 * Контракт снимка памяти процессов (GET /api/engines/process-memory).
 * Отдельный от Runner и MachineStateSchema: старые ответы не меняются.
 *
 * Правила сумм:
 * - каждый PID относится ровно к одной категории (runner / check / external);
 * - проверки (check) не входят в сумму исполнителя-агента;
 * - сумма по процессам НЕ равна занятой RAM операционной системы;
 * - bytes === null означает «нет данных», а не ноль.
 */

/** Период общего сбора, мс. Одновременно идёт не более одного сбора. */
export const PROCESS_MEMORY_PERIOD_MS = 10_000;
/** Снимок старше этого возраста считается stale, мс. */
export const PROCESS_MEMORY_STALE_MS = 30_000;
/** UI опрашивает общий снимок раз в период и только при открытом экране. */
export const PROCESS_MEMORY_UI_POLL_MS = PROCESS_MEMORY_PERIOD_MS;

export const ProcessKindSchema = z.enum(["runner", "check", "external"]);
export type ProcessKind = z.infer<typeof ProcessKindSchema>;

export const MemoryMetricSchema = z.enum(["footprint", "rss", "mixed"]);
export type MemoryMetric = z.infer<typeof MemoryMetricSchema>;

export const SnapshotStateSchema = z.enum(["fresh", "stale", "unavailable", "unsupported"]);
export type SnapshotState = z.infer<typeof SnapshotStateSchema>;

const BytesSchema = z.number().int().nonnegative().nullable();
const PidSchema = z.number().int().positive();

export const ProcessConsumerSchema = z.object({
  kind: ProcessKindSchema,
  /** Устойчивый ключ строки; имена разных проектов могут совпадать, ключ — нет. */
  key: z.string().min(1).max(200),
  project_id: z.number().int().positive().nullable().optional(),
  runner: z.string().min(1).max(100).nullable().optional(),
  run_id: z.number().int().positive().nullable().optional(),
  task_id: z.string().min(1).max(200).nullable().optional(),
  /** Безопасное имя для показа: без путей, аргументов и секретов. */
  name: z.string().min(1).max(120),
  pid: PidSchema.nullable(),
  bytes: BytesSchema,
  metric: MemoryMetricSchema,
  sampled_at: z.string().min(1).nullable(),
  /** true, если часть процессов группы не удалось измерить. */
  partial: z.boolean(),
});
export type ProcessConsumer = z.infer<typeof ProcessConsumerSchema>;

export const ProcessMemoryTotalsSchema = z.object({
  /** Сумма по исполнителям (без проверок); null, если измерить нечего. */
  runners: BytesSchema,
  checks: BytesSchema,
  external: BytesSchema,
});
export type ProcessMemoryTotals = z.infer<typeof ProcessMemoryTotalsSchema>;

export const ProcessMemorySnapshotSchema = z.object({
  state: SnapshotStateSchema,
  sampled_at: z.string().min(1).nullable(),
  metric: MemoryMetricSchema,
  partial: z.boolean(),
  totals: ProcessMemoryTotalsSchema,
  consumers: z.array(ProcessConsumerSchema),
});
export type ProcessMemorySnapshot = z.infer<typeof ProcessMemorySnapshotSchema>;

/** Начальный снимок: данных ещё нет. */
export function unavailableProcessMemory(): ProcessMemorySnapshot {
  return {
    state: "unavailable",
    sampled_at: null,
    metric: "mixed",
    partial: false,
    totals: { runners: null, checks: null, external: null },
    consumers: [],
  };
}

function sumKind(rows: readonly ProcessConsumer[], kind: ProcessKind): number | null {
  let sum: number | null = null;
  for (const r of rows) {
    if (r.kind !== kind || r.bytes === null) continue;
    sum = (sum ?? 0) + r.bytes;
  }
  return sum;
}

/** Суммы по категориям: null-строки не считаются нулём, проверки не попадают в runners. */
export function sumProcessMemory(rows: readonly ProcessConsumer[]): ProcessMemoryTotals {
  return { runners: sumKind(rows, "runner"), checks: sumKind(rows, "check"), external: sumKind(rows, "external") };
}

/** Состояние с учётом возраста: fresh старше 30 с становится stale. */
export function effectiveSnapshotState(s: ProcessMemorySnapshot, nowMs: number): SnapshotState {
  if (s.state !== "fresh") return s.state;
  if (!s.sampled_at) return "unavailable";
  const t = Date.parse(s.sampled_at.includes("T") ? s.sampled_at : s.sampled_at.replace(" ", "T") + "Z");
  if (!Number.isFinite(t)) return "unavailable";
  return nowMs - t > PROCESS_MEMORY_STALE_MS ? "stale" : "fresh";
}
