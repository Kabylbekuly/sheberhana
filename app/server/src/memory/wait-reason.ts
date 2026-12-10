import { effectiveSnapshotState } from "@sheberhana/shared";
import type { MemoryMetric, ProcessConsumer, ProcessMemorySnapshot } from "@sheberhana/shared";

/** Сколько крупнейших строк показывать в каждой категории. */
export const WAIT_TOP_N = 3;

const METRIC_LABEL: Record<MemoryMetric, string> = { footprint: "footprint", rss: "RSS", mixed: "смеш." };

/** Байты для причины ожидания: от ГБ — «1.5 ГБ», иначе «512 МБ». */
export function formatWaitBytes(bytes: number): string {
  const mb = bytes / 2 ** 20;
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} ГБ` : `${Math.round(mb)} МБ`;
}

interface Row {
  label: string;
  bytes: number;
  metric: MemoryMetric;
  partial: boolean;
  projectId: number | null;
}

function render(rows: Row[]): string[] {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.label, (counts.get(r.label) ?? 0) + 1);
  return rows
    .map((r) => {
      // Одинаковые подписи у разных проектов различаем номером проекта.
      const label = (counts.get(r.label) ?? 0) > 1 && r.projectId !== null ? `${r.label} (проект ${r.projectId})` : r.label;
      return `${label} ${r.partial ? "≥" : ""}${formatWaitBytes(r.bytes)} ${METRIC_LABEL[r.metric]}`;
    });
}

function byBytesDesc(a: Row, b: Row): number {
  return b.bytes - a.bytes || a.label.localeCompare(b.label) || (a.projectId ?? 0) - (b.projectId ?? 0);
}

/** Свои процессы (исполнители и проверки) группируются по проекту и исполнителю. */
function ownRows(consumers: readonly ProcessConsumer[]): Row[] {
  const groups = new Map<string, Row>();
  for (const c of consumers) {
    if (c.kind === "external" || c.bytes === null) continue;
    const key = `${c.project_id ?? ""}/${c.runner ?? c.key}`;
    const g = groups.get(key);
    if (g) {
      g.bytes += c.bytes;
      g.partial ||= c.partial;
      if (g.metric !== c.metric) g.metric = "mixed";
    } else {
      groups.set(key, {
        label: c.runner && !c.name.includes(c.runner) ? `${c.name}/${c.runner}` : c.name,
        bytes: c.bytes,
        metric: c.metric,
        partial: c.partial,
        projectId: c.project_id ?? null,
      });
    }
  }
  return [...groups.values()].sort(byBytesDesc).slice(0, WAIT_TOP_N);
}

function externalRows(consumers: readonly ProcessConsumer[]): Row[] {
  return consumers
    .filter((c) => c.kind === "external" && c.bytes !== null)
    .map((c) => ({
      label: c.pid ? `${c.name} PID ${c.pid}` : c.name,
      bytes: c.bytes as number,
      metric: c.metric,
      partial: c.partial,
      projectId: null,
    }))
    .sort(byBytesDesc)
    .slice(0, WAIT_TOP_N);
}

const NOTE: Record<"stale" | "unavailable" | "unsupported", string> = {
  stale: "данные о потребителях памяти устарели",
  unavailable: "данных о потребителях памяти пока нет",
  unsupported: "потребители памяти на этой системе не измеряются",
};

/**
 * Хвост причины ожидания: крупнейшие свои группы и внешние процессы по памяти. Читает только переданный снимок
 * (кеш), ничего не измеряет. Не свежий снимок — короткая пометка без старого рейтинга. cpu — подпись, что рейтинг
 * по памяти и не объясняет загрузку процессора. Пустая строка, если показывать нечего.
 */
export function memoryWaitDetail(snapshot: ProcessMemorySnapshot, nowMs: number, kind: "memory" | "cpu" = "memory"): string {
  const state = effectiveSnapshotState(snapshot, nowMs);
  if (state !== "fresh") return NOTE[state];
  const own = ownRows(snapshot.consumers);
  const ext = externalRows(snapshot.consumers);
  const parts: string[] = [];
  if (own.length) parts.push(`свои: ${render(own).join(", ")}`);
  if (ext.length) parts.push(`чужие: ${render(ext).join(", ")}`);
  if (!parts.length) return "";
  const head = kind === "cpu" ? "по памяти (не причина загрузки CPU)" : "крупнейшие по памяти";
  return `${head} — ${parts.join("; ")}`;
}
