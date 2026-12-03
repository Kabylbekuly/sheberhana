import type { OrchestraStatus } from "@sheberhana/shared";
import { Badge } from "@/components/ui/badge";

/** Подписи статусов оркестра по-русски. */
export const ORCHESTRA_STATUS_LABEL: Record<OrchestraStatus, string> = {
  running: "идёт чат",
  paused: "пауза",
  summary: "итог",
  approved: "итог одобрен",
  swarm: "рой",
  done: "готово",
  stopped: "остановлен",
  failed: "сбой",
};

const VARIANT: Record<OrchestraStatus, "default" | "secondary" | "destructive" | "outline"> = {
  running: "default",
  paused: "outline",
  summary: "default",
  approved: "secondary",
  swarm: "default",
  done: "secondary",
  stopped: "secondary",
  failed: "destructive",
};

/** Адрес списка оркестров проекта. */
export function orchestrasUrl(pid: number): string {
  return `/p/${pid}/orchestras`;
}

/** Адрес страницы оркестра. */
export function orchestraUrl(pid: number, id: number): string {
  return `/p/${pid}/orchestras/${id}`;
}

/** Адрес страницы итога оркестра. */
export function orchestraSummaryUrl(pid: number, id: number): string {
  return `/p/${pid}/orchestras/${id}/summary`;
}

/** Значок состояния оркестра: подпись есть всегда, цвет — дополнение. */
export function OrchestraStatusBadge({ status }: { status: OrchestraStatus }) {
  const muted = VARIANT[status] === "secondary" ? "text-muted-foreground" : undefined;
  return (
    <Badge variant={VARIANT[status]} data-status={status} className={muted}>
      {ORCHESTRA_STATUS_LABEL[status]}
    </Badge>
  );
}
