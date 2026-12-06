import type { OrchestraStatus } from "@sheberhana/shared";
import { Badge } from "@/components/ui/badge";
import { t } from "@/i18n";

/** Подписи статусов оркестра. */
export const ORCHESTRA_STATUS_LABEL: Record<OrchestraStatus, string> = {
  get running() { return t("идёт чат"); },
  get paused() { return t("пауза", "orchestra"); },
  get summary() { return t("итог", "orchestra"); },
  get approved() { return t("итог одобрен"); },
  get swarm() { return t("рой"); },
  get done() { return t("готово"); },
  get stopped() { return t("остановлен"); },
  get failed() { return t("сбой"); },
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
