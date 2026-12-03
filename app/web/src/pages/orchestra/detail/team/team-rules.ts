import type { AgentRole, OrchestraDetail, OrchestraPhase } from "@sheberhana/shared";

/** Подписи частей чата. */
export const PHASE_LABEL: Record<OrchestraPhase, string> = {
  need: "что нужно",
  build: "как сделать",
  curate: "куратор",
  review: "проверка",
};

export const PHASE_ORDER: OrchestraPhase[] = ["need", "build", "curate", "review"];

/** Подписи видов прав роли. */
export const RIGHTS_LABEL: Record<AgentRole, string> = {
  lead: "ведущий",
  worker: "исполнитель",
  reviewer: "проверяющий",
};

/**
 * Правки команды разрешены, пока роли не одобрены (`running`/`paused`, этап `team`)
 * и на итоге (`summary`); в старой сборке — никогда.
 */
export function canEditTeam(detail: OrchestraDetail, readOnly: boolean): boolean {
  if (readOnly) return false;
  const { status } = detail.orchestra;
  if (status === "summary") return true;
  return (status === "running" || status === "paused") && detail.stage === "team";
}

/** Страница базы знаний `kb:<id>` → адрес; путь в проекте → null. */
export function kbHref(pid: number, entry: string): string | null {
  const m = /^kb:(\d+)$/.exec(entry);
  return m ? `/p/${pid}/kb/${m[1]}` : null;
}

/** Первая непустая строка инструкции. */
export function firstLine(text: string): string {
  return text.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
}
