import type { AgentRole, OrchestraDetail, OrchestraPhase } from "@sheberhana/shared";
import { t } from "@/i18n";

/** Подписи частей чата. */
export const PHASE_LABEL: Record<OrchestraPhase, string> = {
  get need() { return t("что нужно"); },
  get build() { return t("как сделать"); },
  get curate() { return t("куратор"); },
  get review() { return t("проверка"); },
};

export const PHASE_ORDER: OrchestraPhase[] = ["need", "build", "curate", "review"];

/** Подписи видов прав роли. */
export const RIGHTS_LABEL: Record<AgentRole, string> = {
  get lead() { return t("ведущий", "rights"); },
  get worker() { return t("исполнитель"); },
  get reviewer() { return t("проверяющий"); },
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
